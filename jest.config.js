/** @type {import('ts-jest').JestConfigWithTsJest} **/
module.exports = {
  testEnvironment: "node",
  // rssmention-ui has its own tests (jsdom), run in its directory
  testPathIgnorePatterns: ["/node_modules/", "<rootDir>/rssmention-ui/"],
  modulePathIgnorePatterns: ["<rootDir>/rssmention-ui/"],
  transform: {
    "^.+.tsx?$": ["ts-jest",{}],
  },
};
