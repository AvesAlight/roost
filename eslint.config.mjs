import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    linterOptions: {
      reportUnusedDisableDirectives: "error",
    },
  },
  tseslint.configs.recommended,
  {
    // Bundled plugins build from the public `roost/plugin` surface alone, so
    // a project can copy one and run it via plugin_paths.
    files: ["src/orchestrator/plugins/*/*.ts"],
    // Shared plugin-api internals keep their own unit tests.
    ignores: ["src/orchestrator/plugins/__tests__/**"],
    rules: {
      "no-restricted-imports": ["error", {
        patterns: [{
          regex: "^\\.\\./(?!\\.\\./plugin-api\\.js$)",
          message: "bundled plugins import roost only via ../../plugin-api.js (the roost/plugin surface) and their own directory.",
        }],
      }],
    },
  },
);
