import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "node_modules/**",
      "dist/**",
      "coverage/**",
      "test-results/**",
      "playwright-report/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["eslint.config.mjs", "tooling/**/*.mjs"],
    languageOptions: {
      globals: {
        ...globals.node,
        chrome: "readonly",
      },
    },
    rules: {
      "no-console": "off",
    },
  },
  {
    files: ["tooling/extension-regression.mjs"],
    languageOptions: {
      globals: {
        ...globals.node,
        ...globals.browser,
        chrome: "readonly",
      },
    },
  },
  {
    files: ["src/contracts/**/*.ts", "test/support/**/*.ts"],
    languageOptions: {
      globals: globals.es2022,
    },
    rules: {
      "@typescript-eslint/consistent-type-imports": [
        "error",
        { "fixStyle": "separate-type-imports" },
      ],
      "@typescript-eslint/no-explicit-any": "error",
    },
  },
);
