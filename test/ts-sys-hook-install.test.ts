/**
 * The hook as users enable it: the environment variable is set before this
 * parser is loaded. A separate file, because patching `ts.sys` is permanent
 * for the worker.
 */
import { describe, it, assert, beforeAll, afterAll } from "vitest"
import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import type ts from "typescript"
import * as tsParser from "@typescript-eslint/parser"

// eslint-disable-next-line no-process-env -- the opt-in flag under test
process.env.VUE_ESLINT_PARSER_EXPERIMENTAL_TS_SYS_HOOK = "1"
const { parseForESLint } = await import("../src")

function programOf(services: unknown): ts.Program {
    return (services as { program: ts.Program }).program
}

describe("ts.sys.readFile hook enabled by the environment variable", () => {
    let dir: string

    beforeAll(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-sys-hook-install-"))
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
                `<script setup lang="ts" generic="T">
import { load } from "./util"
const value: Promise<number> = load()
</script>
<template><div>{{ value }}</div></template>
`,
            )
        }
    })

    afterAll(() => {
        tsParser.clearCaches()
        fs.rmSync(dir, { recursive: true, force: true })
    })

    it("reuses the program created by a .ts file for every .vue file", () => {
        const options = {
            projectService: true,
            tsconfigRootDir: dir,
            extraFileExtensions: [".vue"],
        }
        // A `.ts` file first: the program is created before any `.vue` parse,
        // so TypeScript reads the `.vue` files with the fallback parser.
        const utilPath = path.join(dir, "util.ts")
        const util = tsParser.parseForESLint(
            fs.readFileSync(utilPath, "utf8"),
            { ...options, filePath: utilPath },
        )
        const programs = ["A", "B", "C"].map((name) => {
            const filePath = path.join(dir, `${name}.vue`)
            const { services } = parseForESLint(
                fs.readFileSync(filePath, "utf8"),
                { ...options, filePath, parser: tsParser },
            )
            return programOf(services)
        })
        assert.strictEqual(programs[0], programOf(util.services))
        assert.strictEqual(programs[1], programs[0])
        assert.strictEqual(programs[2], programs[0])
    })
})
