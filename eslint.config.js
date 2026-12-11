const js = require('@eslint/js');
const globals = require('globals');

module.exports = [
  { ignores: ['node_modules/**', 'docs/**', 'deploy-vps/**', 'coverage/**'] },
  js.configs.recommended,
  {
    files: ['**/*.js'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'commonjs',
      globals: { ...globals.node },
    },
    rules: {
      'no-unused-vars': 'off',
      'no-empty': 'off',
      'no-useless-escape': 'off',
      'no-prototype-builtins': 'off',
      'no-control-regex': 'off',
      'no-case-declarations': 'off',
      'no-inner-declarations': 'off',
      // Nova no recommended do eslint 10; acusa 14 pontos em codigo ja estavel (init defensivo). Revisar depois, sem mexer em codigo na troca de versao.
      'no-useless-assignment': 'off',
    },
  },
];
