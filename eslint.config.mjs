import path from 'node:path';
import { fileURLToPath } from 'node:url';

import prettier from 'eslint-config-prettier';

import apify from '@apify/eslint-config/ts.js';
import globals from 'globals';

// Nearest tsconfig for each file (root `src/`, `mcp/src/`). One `parserOptions.project`
// cannot include files outside the root tsconfig `include`.
const tsconfigRootDir = path.dirname(fileURLToPath(import.meta.url));

// eslint-disable-next-line import-x/no-default-export
export default [
    { ignores: ['**/dist', '**/test', 'eslint.config.mjs'] },
    ...apify,
    prettier,
    {
        files: ['**/*.ts', '**/*.tsx', '**/*.mts', '**/*.cts'],
        languageOptions: {
            parserOptions: {
                projectService: true,
                tsconfigRootDir,
            },
        },
    },
    {
        languageOptions: {
            globals: {
                ...globals.node,
                ...globals.jest,
            },
        },
        rules: {
            'no-console': 0,
        },
    },
];
