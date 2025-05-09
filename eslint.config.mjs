import js from "@eslint/js";
import globals from "globals";

export default [
    {
        ignores: ['dist', 'distcleanup'],
    },
    js.configs.recommended,
    {
        languageOptions: {
            ecmaVersion: 2020,
            globals: {
                ...globals.node,
            },
        },
        rules: {
        },
    },
];
