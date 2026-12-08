// house3d: ESLint flat config (`npm run lint`): the recommended rules plus a few that catch real
// bugs. Formatting is not linted (the code keeps its own compact style).
import js from '@eslint/js';
import globals from 'globals';

export default [
  { ignores: ['dist/**', 'dist-demo/**', 'public/**', 'node_modules/**', 'coverage/**'] },
  js.configs.recommended,
  {
    files: ['src/**/*.js'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'module', globals: { ...globals.browser } },
  },
  {
    files: ['test/**/*.js', '*.config.js'],
    // test/setup.js stubs window (= globalThis) and localStorage for the modules under test
    languageOptions: { ecmaVersion: 2023, sourceType: 'module', globals: { ...globals.node, window: 'writable', localStorage: 'readonly' } },
  },
  {
    rules: {
      'no-unused-vars': ['error', { args: 'after-used', ignoreRestSiblings: true, caughtErrors: 'none' }],
      eqeqeq: ['error', 'smart'],
      'no-self-compare': 'error',
      'no-template-curly-in-string': 'error',
      'no-unmodified-loop-condition': 'error',
      'no-unreachable-loop': 'error',
      'array-callback-return': 'error',
      'no-throw-literal': 'error',
      'no-var': 'error',
      'no-use-before-define': ['error', { functions: false, classes: true, variables: false }],
    },
  },
];
