import { describe, it, assert, beforeEach, afterEach, vi } from "vitest"
import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import ts from "typescript"
import * as tsParser from "@typescript-eslint/parser"
import { parseForESLint } from "../src"
import type { ParserObject } from "../src/common/parser-object"
import {
    _patchTsSysForTesting,
    _resetForTesting,
    getTypeScriptCodeOfSFC,
} from "../src/ts-sys-hook"

// `@typescript-eslint/parser` has both `parse` and `parseForESLint`.
const tsParserObject = tsParser as unknown as ParserObject

const SFCS: Record<string, string> = {
    "Script.vue": `<template><div>{{ count }}</div></template>
<script lang="ts">
import { defineComponent } from "vue"
export default defineComponent({ data: () => ({ count: 1 as number }) })
</script>
<style>div { color: v-bind(color) }</style>
`,
    "Setup.vue": `<script setup lang="ts">
const props = defineProps<{ count: number }>()
</script>
<template><div v-for="i in props.count" :key="i">{{ i }}</div></template>
`,
    "Generic.vue": `<script setup lang="ts" generic="T extends string, U = number">
defineProps<{ value: T; other?: U }>()
</script>
<template><div /></template>
`,
    "Both.vue": `<script lang="ts">
export default { inheritAttrs: false }
</script>
<script setup lang="ts">
import { ref } from "vue"
const count = ref(0)
export type Count = number
</script>
<template><div>{{ count }}</div></template>
`,
    "Vapor.vue": `<script vapor lang="ts">
const props = defineProps<{ count: number }>()
</script>
<template><div>{{ props.count }}</div></template>
`,
    "TsInTemplate.vue": `<template><div @click="count = (count as number) + 1">{{ <string>label }}</div></template>
<script setup lang="ts">
import { ref } from "vue"
const count = ref<number>(0)
const label: unknown = "a"
</script>
`,
    "NoScript.vue": `<template><div>static</div></template>
`,
}

/**
 * Parse the SFC as ESLint would and return the code the script parser got
 * together with `projectService` — the text TypeScript gets for the file.
 */
function codeGivenToScriptParser(filePath: string, sfc: string): string {
    let received: string | undefined
    parseForESLint(sfc, {
        filePath,
        projectService: true,
        parser: {
            parseForESLint(code: string, options: any) {
                if (options.projectService) {
                    received = code
                }
                return tsParser.parseForESLint(code, {
                    ...options,
                    projectService: undefined,
                })
            },
        },
    })
    assert.isDefined(received)
    return received
}

describe("getTypeScriptCodeOfSFC", () => {
    _patchTsSysForTesting({ readFile: () => undefined }, parseForESLint)

    for (const [name, sfc] of Object.entries(SFCS)) {
        it(`returns the code the script parser receives for ${name}`, () => {
            const filePath = path.join(os.tmpdir(), name)
            const options = {
                parser: tsParserObject,
                projectService: true,
            }
            assert.strictEqual(
                getTypeScriptCodeOfSFC(filePath, sfc, options),
                codeGivenToScriptParser(filePath, sfc),
            )
        })
    }

    it("delegates to the parser map by lang", () => {
        const filePath = path.join(os.tmpdir(), "Setup.vue")
        const options = {
            parser: { js: "espree", ts: tsParserObject },
            projectService: true,
        }
        assert.strictEqual(
            getTypeScriptCodeOfSFC(filePath, SFCS["Setup.vue"], options),
            codeGivenToScriptParser(filePath, SFCS["Setup.vue"]),
        )
    })

    it("returns null when a pre-parse fails", () => {
        const broken = `<script>export default {}</script>
<script setup lang="ts">const a: = 1</script>`
        const options = {
            parser: tsParserObject,
            projectService: true,
        }
        assert.isNull(
            getTypeScriptCodeOfSFC(
                path.join(os.tmpdir(), "Broken.vue"),
                broken,
                options,
            ),
        )
    })
})

describe("patched ts.sys.readFile", () => {
    beforeEach(() => _resetForTesting())

    function createSys(files: Record<string, string>) {
        const reads: string[] = []
        const sys = {
            readFile(filePath: string) {
                reads.push(filePath)
                return files[filePath]
            },
        }
        _patchTsSysForTesting(sys, parseForESLint)
        return { sys, reads }
    }

    it("returns the script code for a .vue path", () => {
        const filePath = path.join(os.tmpdir(), "Setup.vue")
        const { sys } = createSys({ [filePath]: SFCS["Setup.vue"] })
        // No `.vue` parsed yet: falls back to @typescript-eslint/parser.
        assert.strictEqual(
            sys.readFile(filePath),
            codeGivenToScriptParser(filePath, SFCS["Setup.vue"]),
        )
    })

    it("passes other files through", () => {
        const filePath = path.join(os.tmpdir(), "util.ts")
        const { sys } = createSys({ [filePath]: "export const a = 1\n" })
        assert.strictEqual(sys.readFile(filePath), "export const a = 1\n")
    })

    it("wraps readFile once when several copies of the parser are loaded", async () => {
        const filePath = path.join(os.tmpdir(), "Setup.vue")
        const { sys } = createSys({ [filePath]: SFCS["Setup.vue"] })
        vi.resetModules()
        const otherCopy = await import("../src/ts-sys-hook")
        otherCopy._patchTsSysForTesting(sys, parseForESLint)
        assert.strictEqual(
            sys.readFile(filePath),
            codeGivenToScriptParser(filePath, SFCS["Setup.vue"]),
        )
    })

    it("returns undefined for a missing .vue file", () => {
        const { sys } = createSys({})
        assert.isUndefined(sys.readFile(path.join(os.tmpdir(), "Missing.vue")))
    })
})

describe("with type-aware linting", () => {
    let dir: string

    // `project` with `extraFileExtensions` always uses watch programs, also in
    // CLI runs (typescript-eslint#9504).
    const modes = {
        projectService: () => ({ projectService: true }),
        project: () => ({ project: path.join(dir, "tsconfig.json") }),
    }

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-sys-hook-"))
        fs.writeFileSync(
            path.join(dir, "tsconfig.json"),
            JSON.stringify({
                compilerOptions: { strict: true, noEmit: true },
                include: ["**/*.ts", "**/*.vue"],
            }),
        )
        fs.writeFileSync(
            path.join(dir, "util.ts"),
            "export const load = async (): Promise<number> => 1\n",
        )
        for (const name of ["A", "B", "C"]) {
            fs.writeFileSync(
                path.join(dir, `${name}.vue`),
                `<script setup lang="ts">
import { load } from "./util"
const value: Promise<number> = load()
</script>
<template><div>${name}</div></template>
`,
            )
        }
        tsParser.clearCaches()
    })

    afterEach(() => {
        tsParser.clearCaches()
        fs.rmSync(dir, { recursive: true, force: true })
    })

    function lintPrograms(mode: keyof typeof modes) {
        return ["A", "B", "C"].map((name) => {
            const filePath = path.join(dir, `${name}.vue`)
            const { services } = parseForESLint(
                fs.readFileSync(filePath, "utf8"),
                {
                    filePath,
                    parser: tsParser,
                    ...modes[mode](),
                    tsconfigRootDir: dir,
                    extraFileExtensions: [".vue"],
                },
            )
            return (services as unknown as { program: ts.Program }).program
        })
    }

    // Order matters: patching `ts.sys` is permanent, and `clearCaches()` only
    // drops the project service. The controls without the hook run first.
    it.each(Object.keys(modes) as (keyof typeof modes)[])(
        "rebuilds the program for every .vue file without the hook (%s)",
        (mode) => {
            const [a, b, c] = lintPrograms(mode)
            assert.notStrictEqual(a, b)
            assert.notStrictEqual(b, c)
        },
    )

    it.each(Object.keys(modes) as (keyof typeof modes)[])(
        "reuses one program for every .vue file with the hook (%s)",
        (mode) => {
            _patchTsSysForTesting(ts.sys, parseForESLint)
            const [a, b, c] = lintPrograms(mode)
            assert.strictEqual(a, b)
            assert.strictEqual(b, c)
            // TypeScript holds the script code, and the type of it is real
            const source = c.getSourceFile(path.join(dir, "C.vue"))!
            assert.strictEqual(
                source.text,
                codeGivenToScriptParser(
                    path.join(dir, "C.vue"),
                    fs.readFileSync(path.join(dir, "C.vue"), "utf8"),
                ),
            )
            const checker = c.getTypeChecker()
            const value = source.statements[1] as ts.VariableStatement
            assert.strictEqual(
                checker.typeToString(
                    checker.getTypeAtLocation(
                        value.declarationList.declarations[0].initializer!,
                    ),
                ),
                "Promise<number>",
            )
        },
    )
})
