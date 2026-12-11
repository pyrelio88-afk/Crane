// Minimal ESLint flat config for Crane, used by `npm run lint` and scripts/review.ts.
// Kept deliberately small: it catches real bugs (syntax, undefined names in the browser bundle,
// unreachable code, duplicate keys) and leaves style to the authors. Types are tsc's job.
import js from "@eslint/js";
import tseslint from "typescript-eslint";
import globals from "globals";

const bugRules = {
  "no-unused-vars": "off",
  "no-empty": "off",
  "no-useless-escape": "off",
  "no-control-regex": "off",
  "no-misleading-character-class": "off",
  "no-cond-assign": ["error", "except-parens"],
  "no-prototype-builtins": "off",
  "no-async-promise-executor": "off",
  "no-constant-condition": ["error", { checkLoops: false }],
};

export default [
  { ignores: ["node_modules/**", "dist/**", "ui/dist/**", "ui/node_modules/**", "android/**", "**/target/**", "**/core-dist/**", "desktop/tauri/src-tauri/gen/**", "**/*.min.js"] },
  {
    files: ["scripts/**/*.mjs", "desktop/**/*.mjs", "bin/**/*.js"],
    ...js.configs.recommended,
    languageOptions: { ecmaVersion: 2023, sourceType: "module", globals: { ...globals.node, ...globals.browser } },
    rules: { ...js.configs.recommended.rules, ...bugRules },
  },
  ...tseslint.configs.recommended.map((c) => ({ ...c, files: ["src/**/*.ts", "scripts/**/*.ts", "test/**/*.ts"] })),
  {
    files: ["src/**/*.ts", "scripts/**/*.ts", "test/**/*.ts"],
    languageOptions: { globals: { ...globals.node } },
    rules: {
      ...bugRules,
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unused-vars": "off",
      "@typescript-eslint/no-unused-expressions": "off",
      "@typescript-eslint/no-require-imports": "off",
      "@typescript-eslint/ban-ts-comment": "off",
      "@typescript-eslint/no-empty-object-type": "off",
      "@typescript-eslint/no-non-null-asserted-optional-chain": "off",
      "@typescript-eslint/no-this-alias": "off",
      "@typescript-eslint/no-unsafe-function-type": "off",
      "prefer-const": "off",
    },
  },
];
