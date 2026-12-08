import type { VElement, VText } from "../src/ast"
import { describe, it, assert } from "vitest"
import { parseForESLint } from "../src"

describe("About CRLF tests", () => {
    it("should not contain CR in `<script>` contents.", () => {
        const parsed = parseForESLint(
            `<script>\r
                export default {\r
                    computed: {\r
                        /**\r
                         * @description TEST\r
                         * @param {string} arg - Lorem\r
                         * @return {string} - Some Description\r
                         */\r
                        isForTestingLint (arg) {\r
                            return arg;\r
                        },\r
                    },\r
                };\r
            </script>\r
            `,
            {
                sourceType: "module",
            },
        )
        const script = parsed
            .services!.getDocumentFragment()!
            .children.find(
                (child) => child.type === "VElement" && child.name === "script",
            ) as VElement
        assert.ok(!(script.children[0] as VText).value.includes("\r"))
    })
    it("should contain CRLF in script comment.", () => {
        const parsed = parseForESLint(
            `<script>\r
                export default {\r
                    computed: {\r
                        /**\r
                         * @description TEST\r
                         * @param {string} arg - Lorem\r
                         * @return {string} - Some Description\r
                         */\r
                        isForTestingLint (arg) {\r
                            return arg;\r
                        },\r
                    },\r
                };\r
            </script>\r
            `,
            {
                sourceType: "module",
            },
        )
        assert.ok(parsed.ast.comments![0].value.includes("\r\n"))
    })

    for (const [name, eol, lines] of [
        ["CR", "\r", 1],
        ["CR and CRLF", "\r\r\n", 2],
        ["LS", "\u2028", 1],
        ["PS", "\u2029", 1],
    ] as const) {
        it(`should count ${name} as line terminators in locations.`, () => {
            const parsed = parseForESLint(
                `<template>${eol}<div>{{ a }}</div>${eol}</template>${eol}<script>${eol}export default {}${eol}</script>`,
                { sourceType: "module" },
            )
            const template = parsed
                .services!.getDocumentFragment()!
                .children.find(
                    (child) =>
                        child.type === "VElement" && child.name === "template",
                ) as VElement
            const div = template.children.find(
                (child) => child.type === "VElement",
            ) as VElement
            assert.deepStrictEqual(div.loc, {
                start: { line: 1 + lines, column: 0 },
                end: { line: 1 + lines, column: 18 },
            })
            assert.deepStrictEqual(template.loc.end, {
                line: 1 + lines * 2,
                column: 11,
            })
            assert.deepStrictEqual(parsed.ast.body[0].loc.start, {
                line: 1 + lines * 4,
                column: 0,
            })
        })
    }
})
