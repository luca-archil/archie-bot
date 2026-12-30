// What the buttons on archie's cards do. See Press in packages/core.
import { factPress } from '@archie/memory';
import { remindPress } from './reminder.js';
import { toolPress } from './tool.js';
import { wakesPress } from './wakes.js';

export const PRESSES = [factPress, toolPress, wakesPress, remindPress];
