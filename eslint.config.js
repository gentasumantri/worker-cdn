import js from "@eslint/js"
import globals from "globals"

export default [
  { ignores: [".cloudflare/", ".wrangler/", "dist/"] },
  js.configs.recommended,
  {
    files: ["src/**/*.js"],
    languageOptions: { globals: globals.serviceworker },
  },
  {
    files: ["test/**/*.js"],
    languageOptions: { globals: globals.node },
  },
]
