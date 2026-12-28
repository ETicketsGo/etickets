/* global jest */
// AsyncStorage's native module is absent under jest; the language setting (and others) read it.
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
