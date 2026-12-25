import js from "@eslint/js";
import tseslint from "typescript-eslint";
import prettier from "eslint-config-prettier";

// A later block's `no-restricted-imports` replaces an earlier one's for the files it matches, so every
// layer block repeats this one.
const parentImports = {
  group: ["../*", "../**"],
  message: "Imports that leave the current directory's subtree must use the `@/` alias.",
};

export default tseslint.config(
  {
    ignores: ["dist/**", "node_modules/**", ".playwright-cli/**"],
  },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: ["eslint.config.js"],
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    rules: {
      "@typescript-eslint/consistent-type-imports": ["error", { fixStyle: "inline-type-imports" }],
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      // Stubs and interface implementations are legitimately `async` without awaiting.
      "@typescript-eslint/require-await": "off",
    },
  },
  {
    // AGENTS.md: use the `@/` alias for any import that leaves the current directory's subtree.
    files: ["src/**/*.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [parentImports],
        },
      ],
    },
  },
  {
    // AGENTS.md: `test/` reaches `src/` through `@/` and stays relative to other files under `test/`.
    files: ["test/**/*.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["**/src/*", "**/src/**"],
              message: "Import source modules through the `@/` alias, not a relative path into `src/`.",
            },
          ],
        },
      ],
    },
  },
  {
    // Test doubles return plain values from Promise-typed members on purpose.
    files: ["test/**/*.ts"],
    rules: {
      "@typescript-eslint/await-thenable": "off",
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-base-to-string": "off",
      "@typescript-eslint/unbound-method": "off",
    },
  },
  {
    // docs/decisions/009: a debug record's `message` is a static string and all dynamic data goes in
    // `fields`, where a url is reduced and every value is capped. `debug.log` outlives the terminal,
    // so one interpolated message written a year from now would persist a prompt with every check green.
    files: ["src/**/*.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "CallExpression[callee.property.name='log'] > ObjectExpression > Property[key.name='message'] > TemplateLiteral",
          message: "A log record's `message` must be a static string; put dynamic data in `fields`.",
        },
        {
          selector:
            "CallExpression[callee.property.name='log'] > ObjectExpression > Property[key.name='message'] > BinaryExpression[operator='+']",
          message: "A log record's `message` must be a static string; put dynamic data in `fields`.",
        },
      ],
    },
  },
  {
    // AGENTS.md: dependencies point downward only. browser/ and core/ may reference
    // services/ and cli/ by type only.
    files: ["src/browser/**/*.ts", "src/core/**/*.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            parentImports,
            {
              group: ["@/services/*", "@/services/**", "@/cli/*", "@/cli/**"],
              allowTypeImports: true,
              message:
                "Dependencies point downward only; browser/ and core/ may reference services/ and cli/ by type only.",
            },
          ],
        },
      ],
    },
  },
  {
    // AGENTS.md: services/ sits below cli/.
    files: ["src/services/**/*.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            parentImports,
            {
              group: ["@/cli/*", "@/cli/**"],
              allowTypeImports: true,
              message: "Dependencies point downward only; services/ may reference cli/ by type only.",
            },
          ],
        },
      ],
    },
  },
  prettier,
);
