/** @type {import('ts-jest').JestConfigWithTsJest} **/
module.exports = {
  testEnvironment: "node",
  // feedboard-ui has its own tests (jsdom), run in its directory
  testPathIgnorePatterns: ["/node_modules/", "<rootDir>/feedboard-ui/"],
  modulePathIgnorePatterns: ["<rootDir>/feedboard-ui/"],
  transform: {
    "^.+.tsx?$": ["ts-jest",{}],
  },
};
