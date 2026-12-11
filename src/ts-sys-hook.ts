/**
 * Experimental `ts.sys.readFile` hook for type-aware linting of `.vue` files.
 *
 * `@typescript-eslint/parser` hands TypeScript the code of `<script>` under the
 * `.vue` file name, while TypeScript loaded that file from disk as the whole
 * SFC. The texts differ, so the project service (and the watch program of
 * `parserOptions.project`) rebuilds the program for every `.vue` file.
 *
 * The hook makes TypeScript read a `.vue` file as exactly the code that this
 * parser later passes to the script parser, so the texts match and the program
 * is reused. ESLint itself reads files through `fs` and still sees the SFC.
 *
 * Port of https://github.com/sveltejs/svelte-eslint-parser/pull/895
 * Opt in with `VUE_ESLINT_PARSER_EXPERIMENTAL_TS_SYS_HOOK=1`.
 */
import * as path from "path"
import { createRequire } from "module"
import type { ESLintExtendedProgram } from "./ast/index"
import type { ParserObject } from "./common/parser-object"
import { isParserObject } from "./common/parser-object"
import type { ParserOptions } from "./common/parser-options"
import { parseScript } from "./script/index"

const ENV_FLAG = "VUE_ESLINT_PARSER_EXPERIMENTAL_TS_SYS_HOOK"

type TsSys = {
    readFile(filePath: string, encoding?: string): string | undefined
}
type ParseForESLint = (code: string, options: any) => ESLintExtendedProgram

class Captured {
    public readonly code: string
    public constructor(code: string) {
        this.code = code
    }
}

/**
 * State shared by every copy of this package in the process (e.g. one under
 * `eslint-plugin-vue` and one under the user's config). A second copy must not
 * wrap `readFile` again: it would parse the already extracted `<script>` as an
 * SFC, find no `<script>` in it and give TypeScript an empty file.
 */
type SharedState = {
    patchedSys: WeakSet<TsSys>
    installed: boolean
    vueReadCount: number
    typedVueParseCount: number
}
const SHARED_KEY = Symbol.for("vue-eslint-parser.ts-sys-hook")
// Created only once the hook is enabled.
let shared: SharedState

function useSharedState(): void {
    shared = (globalThis as any)[SHARED_KEY] ??= {
        patchedSys: new WeakSet<TsSys>(),
        installed: false,
        vueReadCount: 0,
        typedVueParseCount: 0,
    }
}

let parseSFC: ParseForESLint | null = null
let rememberedOptions: ParserOptions | null = null
let translating = false
let needsRescan = false

function warn(message: string): void {
    process.stderr.write(
        `[vue-eslint-parser:ts-sys-hook] WARNING: ${message}\n`,
    )
}

function requireFromCwd(id: string): any {
    return createRequire(path.join(process.cwd(), "__placeholder__.js"))(id)
}

/**
 * Get the code this parser passes to the script parser for the given SFC,
 * i.e. the text `@typescript-eslint/parser` gives TypeScript for `filePath`.
 *
 * Runs the SFC through this parser with the script parsers wrapped: the only
 * call that carries `project`/`projectService` is the final `<script>` parse
 * (template expressions, `v-bind()` in styles, `generic` and the pre-parse of
 * `<script setup>` drop them), so its `code` is the answer.
 * @param filePath The path of the `.vue` file.
 * @param sfcCode The source code of the SFC.
 * @param options Parser options with `project` or `projectService` set.
 * @returns The code of `<script>`, or `null` if it could not be computed.
 */
export function getTypeScriptCodeOfSFC(
    filePath: string,
    sfcCode: string,
    options: ParserOptions,
): string | null {
    if (!parseSFC || typeof options.parser === "boolean") {
        return null
    }
    const wrap = (parser: string | ParserObject | undefined): ParserObject => ({
        parseForESLint(code: string, parserOptions: ParserOptions) {
            if (parserOptions.project || parserOptions.projectService) {
                throw new Captured(code)
            }
            return parseScript(code, { ...parserOptions, parser })
        },
        parse: undefined,
    })
    const scriptParsers =
        options.parser &&
        typeof options.parser === "object" &&
        !isParserObject(options.parser)
            ? Object.fromEntries(
                  Object.entries(options.parser).map(([lang, p]) => [
                      lang,
                      p == null ? p : wrap(p),
                  ]),
              )
            : // A map without the `lang` key falls back to `js`.
              { js: wrap(options.parser) }
    // Template expressions don't change the script code, and with the script
    // parser (e.g. `@typescript-eslint/parser` with scope analysis) they would
    // cost several times more. Their parse errors are collected, not thrown.
    const parser = { ...scriptParsers, "<template>": "espree" }

    translating = true
    try {
        parseSFC(sfcCode, {
            ...options,
            filePath,
            parser,
        })
    } catch (error) {
        if (error instanceof Captured) {
            return error.code
        }
    } finally {
        translating = false
    }
    return null
}

/**
 * Options for the files TypeScript reads before the first type-aware `.vue`
 * parse (e.g. a `.ts` file created the program). The captured code does not
 * depend on the options; they only need a parser that understands TypeScript
 * for `generic` and the pre-parse of `<script setup>`.
 */
function getFallbackOptions(): ParserOptions | null {
    const suffix = path.join("@typescript-eslint", "parser", "dist", "index.js")
    for (const [id, mod] of Object.entries(require.cache)) {
        if (id.endsWith(suffix) && isParserObject(mod?.exports)) {
            return { parser: mod.exports as ParserObject, projectService: true }
        }
    }
    return null
}

function patchTsSys(sys: TsSys | undefined): void {
    if (
        !sys ||
        typeof sys.readFile !== "function" ||
        shared.patchedSys.has(sys)
    ) {
        return
    }
    shared.patchedSys.add(sys)
    const readFile = sys.readFile.bind(sys)
    sys.readFile = (filePath, encoding) => {
        const text = readFile(filePath, encoding)
        if (text === undefined || translating || !filePath.endsWith(".vue")) {
            return text
        }
        shared.vueReadCount++
        const options = rememberedOptions ?? getFallbackOptions()
        return (
            (options && getTypeScriptCodeOfSFC(filePath, text, options)) ?? text
        )
    }
}

/**
 * Patch every TypeScript in `require.cache`: the project may have several.
 * Before TypeScript 5.3, `tsserverlibrary.js`, which typescript-eslint's
 * project service loads, is a separate bundle with its own `sys`.
 */
function patchLoadedTypeScripts(): void {
    const lib = path.sep + path.join("typescript", "lib") + path.sep
    for (const [id, mod] of Object.entries(require.cache)) {
        if (
            id.endsWith(`${lib}typescript.js`) ||
            id.endsWith(`${lib}tsserverlibrary.js`)
        ) {
            patchTsSys(mod?.exports?.sys)
        }
    }
}

/**
 * Install the hook. No-op unless `VUE_ESLINT_PARSER_EXPERIMENTAL_TS_SYS_HOOK=1`.
 *
 * Must run before typescript-eslint creates its project service: the service
 * host copies `ts.sys.readFile` when it is created.
 * @param parseForESLint The `parseForESLint` of this parser.
 */
export function installTsSysHook(parseForESLint: ParseForESLint): void {
    // eslint-disable-next-line no-process-env -- opt-in flag
    if (parseSFC || process.env[ENV_FLAG] !== "1") {
        return
    }
    parseSFC = parseForESLint
    useSharedState()
    try {
        // Load the project's TypeScript now, so it is patched before
        // typescript-eslint copies `ts.sys`. Since TypeScript 5.3
        // `tsserverlibrary` only re-exports `typescript`.
        requireFromCwd("typescript")
        requireFromCwd("typescript/lib/tsserverlibrary")
    } catch {
        // Nothing to patch yet; rescanned on the first parse.
    }
    patchLoadedTypeScripts()
    needsRescan = true

    // Another copy of this package has already set up the warning and the banner.
    if (shared.installed) {
        return
    }
    shared.installed = true
    process.on("exit", () => {
        if (shared.typedVueParseCount > 0 && shared.vueReadCount === 0) {
            warn(
                `${shared.typedVueParseCount} .vue file(s) were parsed with type information, ` +
                    "but TypeScript never read a .vue file through the patched ts.sys. " +
                    "Likely causes: `parserOptions.extraFileExtensions` lacks '.vue', " +
                    "or the TypeScript used by typescript-eslint was not loaded through Node's CommonJS loader (e.g. bundled).",
            )
        }
    })
    process.stderr.write(
        `[vue-eslint-parser] ${ENV_FLAG}=1 enables an experimental ts.sys.readFile hook. ` +
            "Behavior may change or be removed in any release.\n",
    )
}

/**
 * Called by `parseForESLint` for every SFC.
 * @param options The parser options.
 */
export function onParseSFC(options: ParserOptions): void {
    if (!parseSFC || translating) {
        return
    }
    if (needsRescan) {
        needsRescan = false
        patchLoadedTypeScripts()
    }
    if (options.project || options.projectService) {
        rememberedOptions = options
        shared.typedVueParseCount++
    }
}

/** Test seam: patch the given `sys` instead of the ones in `require.cache`. */
export function _patchTsSysForTesting(
    sys: TsSys,
    parseForESLint: ParseForESLint,
): void {
    parseSFC = parseForESLint
    useSharedState()
    patchTsSys(sys)
}

/** Test seam. */
export function _resetForTesting(): void {
    useSharedState()
    rememberedOptions = null
    shared.vueReadCount = 0
    shared.typedVueParseCount = 0
}
