import { contract } from './contract.js';
import { make } from './adapters/slack.js';

// The least an adapter must give (README): no mentions in rooms, threads, signed web requests or optional behaviour.
contract('slack, minimal adapter', () => make({ minimal: true }));
