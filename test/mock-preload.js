import { FakeGitHub } from './mock-github.js';

globalThis.fetch = new FakeGitHub().fetch;
