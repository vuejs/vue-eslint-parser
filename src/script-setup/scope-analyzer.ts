import type * as escopeTypes from "eslint-scope"
import type { ParserOptions } from "../common/parser-options"
import type {
    Reference,
    VAttribute,
    VDirective,
    VDocumentFragment,
    VElement,
    VExpressionContainer,
} from "../ast/index"
import { traverseNodes } from "../ast/index"
import { getEslintScope } from "../common/eslint-scope"
import {
    findGenericDirective,
    isScriptElement,
    isScriptSetupElement,
} from "../common/ast-utils"
import { camelize } from "../utils/utils"

const BUILTIN_COMPONENTS = new Set([
    "template",
    "slot",
    "component",
    "Component",
    "transition",
    "Transition",
    "transition-group",
    "TransitionGroup",
    "keep-alive",
    "KeepAlive",
    "teleport",
    "Teleport",
    "suspense",
    "Suspense",
])

const BUILTIN_DIRECTIVES = new Set([
    "bind",
    "on",
    "text",
    "html",
    "show",
    "if",
    "else",
    "else-if",
    "for",
    "model",
    "slot",
    "pre",
    "cloak",
    "once",
    "memo",
    "is",
])

/**
 * @see https://github.com/vuejs/core/blob/48de8a42b7fed7a03f7f1ff5d53d6a704252cafe/packages/shared/src/domTagConfig.ts#L5-L28
 */
// https://developer.mozilla.org/en-US/docs/Web/HTML/Element
const HTML_TAGS =
    "html,body,base,head,link,meta,style,title,address,article,aside,footer," +
    "header,h1,h2,h3,h4,h5,h6,nav,section,div,dd,dl,dt,figcaption," +
    "figure,picture,hr,img,li,main,ol,p,pre,ul,a,b,abbr,bdi,bdo,br,cite,code," +
    "data,dfn,em,i,kbd,mark,q,rp,rt,ruby,s,samp,small,span,strong,sub,sup," +
    "time,u,var,wbr,area,audio,map,track,video,embed,object,param,source," +
    "canvas,script,noscript,del,ins,caption,col,colgroup,table,thead,tbody,td," +
    "th,tr,button,datalist,fieldset,form,input,label,legend,meter,optgroup," +
    "option,output,progress,select,textarea,details,dialog,menu," +
    "summary,template,blockquote,iframe,tfoot"

// https://developer.mozilla.org/en-US/docs/Web/SVG/Element
const SVG_TAGS =
    "svg,animate,animateMotion,animateTransform,circle,clipPath,color-profile," +
    "defs,desc,discard,ellipse,feBlend,feColorMatrix,feComponentTransfer," +
    "feComposite,feConvolveMatrix,feDiffuseLighting,feDisplacementMap," +
    "feDistanceLight,feDropShadow,feFlood,feFuncA,feFuncB,feFuncG,feFuncR," +
    "feGaussianBlur,feImage,feMerge,feMergeNode,feMorphology,feOffset," +
    "fePointLight,feSpecularLighting,feSpotLight,feTile,feTurbulence,filter," +
    "foreignObject,g,hatch,hatchpath,image,line,linearGradient,marker,mask," +
    "mesh,meshgradient,meshpatch,meshrow,metadata,mpath,path,pattern," +
    "polygon,polyline,radialGradient,rect,set,solidcolor,stop,switch,symbol," +
    "text,textPath,title,tspan,unknown,use,view"

const NATIVE_TAGS = new Set([...HTML_TAGS.split(","), ...SVG_TAGS.split(",")])

const COMPILER_MACROS_AT_ROOT = new Set([
    "defineProps",
    "defineEmits",
    "defineExpose",
    "withDefaults",
    // Added in Vue 3.3
    "defineOptions",
    "defineSlots",
    // Added in Vue 3.4
    "defineModel",
])

function capitalize(str: string) {
    return str[0].toUpperCase() + str.slice(1)
}

// Initializers that can define a component and can never be a ref.
// https://github.com/vuejs/core/blob/v3.5.46/packages/compiler-sfc/src/compileScript.ts#L1315-L1341
const NEVER_REF_NODE_TYPES = new Set([
    "ArrayExpression",
    "ArrowFunctionExpression",
    "ClassExpression",
    "FunctionExpression",
    "ObjectExpression",
    "TaggedTemplateExpression",
])

/**
 * Checks whether Vue's `compileScript` treats the variable as `setup-const`,
 * which is resolved before refs and other bindings.
 */
function isSetupConst(variable: escopeTypes.Variable | undefined) {
    // Skip types and overload signatures that share the name with the value.
    const def: any = variable?.defs.find(
        (d: any) => d.type !== "Type" && d.node.type !== "TSDeclareFunction",
    )
    switch (def?.node.type) {
        case "FunctionDeclaration":
            return true
        case "ClassDeclaration":
            return !def.node.declare
        case "ImportNamespaceSpecifier":
            return def.parent.importKind !== "type"
        case "ImportDefaultSpecifier":
        case "ImportSpecifier":
            return (
                def.parent.importKind !== "type" &&
                def.node.importKind !== "type" &&
                // In Vue, only imports from `vue` and default imports from
                // `.vue` files take precedence.
                // e.g. with `import Foo from './Foo'` and `const foo = ref()`,
                // `<foo>` renders `foo`, so `Foo` is actually unused.
                // https://github.com/vuejs/core/blob/v3.5.46/packages/compiler-sfc/src/compileScript.ts#L756-L761
                (def.parent.source.value === "vue" ||
                    (isDefaultImport(def.node) &&
                        def.parent.source.value.endsWith(".vue")))
            )
        case "VariableDeclarator":
            return (
                def.parent.kind === "const" &&
                def.node.id.type === "Identifier" &&
                NEVER_REF_NODE_TYPES.has(unwrapTSNode(def.node.init)?.type)
            )
        default:
            return false
    }
}

/**
 * Checks for `import Foo from` and `import { default as Foo } from`.
 */
function isDefaultImport(node: any) {
    return (
        node.type === "ImportDefaultSpecifier" ||
        (node.imported.name ?? node.imported.value) === "default"
    )
}

/**
 * Get the expression without TypeScript wrappers. e.g. `{} as Foo` -> `{}`
 */
function unwrapTSNode(node: any) {
    let target = node
    while (target?.type.startsWith("TS") && target.expression) {
        target = target.expression
    }
    return target
}

/**
 * Analyze `<script setup>` scope.
 * This method does the following process:
 *
 * 1. Add a virtual reference to the variables used in the template to mark them as used.
 * (This is the same way typescript-eslint marks a `React` variable.)
 *
 * 2. If compiler macros were used, add these variables as global variables.
 */
export function analyzeScriptSetupScope(
    scopeManager: escopeTypes.ScopeManager,
    templateBody: VElement | undefined,
    df: VDocumentFragment,
    parserOptions: ParserOptions,
): void {
    analyzeUsedInTemplateVariables(scopeManager, templateBody, df)

    analyzeScriptSetupVariables(scopeManager, df, parserOptions)
}

function extractVariables(scopeManager: escopeTypes.ScopeManager) {
    const scriptVariables = new Map<string, escopeTypes.Variable>()
    const globalScope = scopeManager.globalScope
    if (!globalScope) {
        return scriptVariables
    }
    for (const variable of globalScope.variables) {
        scriptVariables.set(variable.name, variable)
    }
    const moduleScope = globalScope.childScopes.find(
        (scope) => scope.type === "module",
    )
    for (const variable of moduleScope?.variables ?? []) {
        scriptVariables.set(variable.name, variable)
    }
    return scriptVariables
}

/**
 * Analyze the variables used in the template.
 * Add a virtual reference to the variables used in the template to mark them as used.
 * (This is the same way typescript-eslint marks a `React` variable.)
 */
function analyzeUsedInTemplateVariables(
    scopeManager: escopeTypes.ScopeManager,
    templateBody: VElement | undefined,
    df: VDocumentFragment,
) {
    const scriptVariables = extractVariables(scopeManager)

    const markedVariables = new Set<string>()

    /**
     * @see https://github.com/vuejs/vue-next/blob/48de8a42b7fed7a03f7f1ff5d53d6a704252cafe/packages/compiler-core/src/transforms/transformElement.ts#L335
     */
    function markSetupReferenceVariableAsUsed(name: string) {
        const camelName = camelize(name)
        const names = [name, camelName, capitalize(camelName)]
        // Like Vue, `setup-const` bindings (e.g. `.vue` imports and functions)
        // take precedence over refs with a similar name.
        const found =
            names.find((n) => isSetupConst(scriptVariables.get(n))) ??
            names.find((n) => scriptVariables.has(n))
        if (found) {
            markVariableAsUsed(found)
            return true
        }
        return false
    }

    function markVariableAsUsed(nameOrRef: string | Reference) {
        let name: string
        let isValueReference: boolean | undefined
        let isTypeReference: boolean | undefined
        if (typeof nameOrRef === "string") {
            name = nameOrRef
        } else {
            name = nameOrRef.id.name
            isValueReference = nameOrRef.isValueReference
            isTypeReference = nameOrRef.isTypeReference
        }
        const variable = scriptVariables.get(name)
        if (!variable || variable.identifiers.length === 0) {
            return
        }
        if (markedVariables.has(name)) {
            return
        }
        markedVariables.add(name)

        const reference = new (getEslintScope().Reference)()
        ;(reference as any).vueUsedInTemplate = true // Mark for debugging.
        reference.from = variable.scope
        reference.identifier = variable.identifiers[0]
        reference.isWrite = () => false
        reference.isWriteOnly = () => false
        reference.isRead = () => true
        reference.isReadOnly = () => true
        reference.isReadWrite = () => false
        // For typescript-eslint
        reference.isValueReference = isValueReference
        reference.isTypeReference = isTypeReference

        variable.references.push(reference)
        reference.resolved = variable

        // This needs to be marked to avoid false positives with `@typescript-eslint/no-unused-vars` and `no-useless-assignment`.
        ;(variable as any).eslintUsed = true
    }

    function processVExpressionContainer(node: VExpressionContainer) {
        for (const reference of node.references.filter(
            (ref) => ref.variable == null,
        )) {
            markVariableAsUsed(reference)
        }
    }

    function processVElement(node: VElement) {
        let name = node.rawName
        const isAttr = node.startTag.attributes.find(
            (attr): attr is VAttribute =>
                !attr.directive && attr.key.name === "is",
        )
        if (
            isAttr?.value?.value.startsWith("vue:") &&
            name !== "component" &&
            name !== "Component"
        ) {
            // e.g. <tr is="vue:my-row">
            // https://github.com/vuejs/core/blob/bf5f0dd877dd3c23ce85c2cbc1dd771567e84c8c/packages/compiler-core/src/transforms/transformElement.ts#L274-L282
            name = isAttr.value.value.slice(4)
        } else if (node.rawName === node.name && NATIVE_TAGS.has(name)) {
            return
        }
        // `name` is empty for `is="vue:"`.
        if (!name || BUILTIN_COMPONENTS.has(name)) {
            return
        }
        if (!markSetupReferenceVariableAsUsed(name)) {
            // Check namespace
            // https://github.com/vuejs/vue-next/blob/48de8a42b7fed7a03f7f1ff5d53d6a704252cafe/packages/compiler-core/src/transforms/transformElement.ts#L306
            const dotIndex = name.indexOf(".")
            if (dotIndex > 0) {
                markSetupReferenceVariableAsUsed(name.slice(0, dotIndex))
            }
        }
    }

    function processVAttribute(node: VAttribute | VDirective) {
        if (node.directive) {
            if (BUILTIN_DIRECTIVES.has(node.key.name.name)) {
                return
            }
            markSetupReferenceVariableAsUsed(`v-${node.key.name.rawName}`)
        } else if (node.key.name === "ref" && node.value) {
            markVariableAsUsed(node.value.value)
        }
    }

    if (templateBody) {
        // Analyze `<template>`
        traverseNodes(templateBody, {
            enterNode(node) {
                if (node.type === "VExpressionContainer") {
                    processVExpressionContainer(node)
                } else if (node.type === "VElement") {
                    processVElement(node)
                } else if (node.type === "VAttribute") {
                    processVAttribute(node)
                }
            },
            leaveNode() {
                /* noop */
            },
        })
    }

    for (const child of df.children) {
        if (child.type === "VElement") {
            if (isScriptSetupElement(child)) {
                // Analyze <script setup lang="ts" generic="...">
                const generic = findGenericDirective(child)
                if (generic) {
                    processVExpressionContainer(generic.value)
                }
            } else if (child.name === "style") {
                // Analyze CSS v-bind()
                for (const node of child.children) {
                    if (node.type === "VExpressionContainer") {
                        processVExpressionContainer(node)
                    }
                }
            }
        }
    }
}

/**
 * Analyze <script setup> variables.
 * - Analyze compiler macros.
 *   If compiler macros were used, add these variables as global variables.
 * - Generic variables.
 *   If defined generics are used, add these variables as global variables.
 */
function analyzeScriptSetupVariables(
    scopeManager: escopeTypes.ScopeManager,
    df: VDocumentFragment,
    parserOptions: ParserOptions,
) {
    const globalScope = scopeManager.globalScope
    if (!globalScope) {
        return
    }
    const customMacros = new Set(
        parserOptions.vueFeatures?.customMacros &&
            Array.isArray(parserOptions.vueFeatures.customMacros)
            ? parserOptions.vueFeatures.customMacros
            : [],
    )

    const genericDefineNames = new Set<string>()
    const scriptElements = df.children.filter(isScriptElement)
    const scriptSetupElement = scriptElements.find(isScriptSetupElement)
    if (scriptSetupElement && findGenericDirective(scriptSetupElement)) {
        for (const variable of scriptSetupElement.variables) {
            if (variable.kind === "generic") {
                genericDefineNames.add(variable.id.name)
            }
        }
    }

    const newThrough: escopeTypes.Reference[] = []
    for (const reference of globalScope.through) {
        if (
            COMPILER_MACROS_AT_ROOT.has(reference.identifier.name) ||
            customMacros.has(reference.identifier.name)
        ) {
            if (
                reference.from.type === "global" ||
                reference.from.type === "module"
            ) {
                addCompilerMacroVariable(reference)
                // This reference is removed from `Scope#through`.
                continue
            }
        }
        if (genericDefineNames.has(reference.identifier.name)) {
            addGenericVariable(reference)
            // This reference is removed from `Scope#through`.
            continue
        }

        newThrough.push(reference)
    }

    globalScope.through = newThrough

    function addCompilerMacroVariable(reference: escopeTypes.Reference) {
        addVariable(globalScope, reference)
    }

    function addGenericVariable(reference: escopeTypes.Reference) {
        addVariable(globalScope, reference)
    }
}

function addVariable(
    scope: escopeTypes.Scope,
    reference: escopeTypes.Reference,
) {
    const name = reference.identifier.name
    let variable = scope.set.get(name)
    if (!variable) {
        variable = new (getEslintScope().Variable)()
        variable.name = name
        variable.scope = scope
        scope.variables.push(variable)
        scope.set.set(name, variable)
    }
    // Links the variable and the reference.
    reference.resolved = variable
    variable.references.push(reference)
}
