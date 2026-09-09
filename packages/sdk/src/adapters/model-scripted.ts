/**
 * The scripted model (SPEC §15, §18): a ModelProvider that plays a fixed
 * list of turns in order. It is what makes the 3-minute demo — and every
 * agent-step test — run deterministically, offline, without an API key.
 */

import { EngineError } from '../errors.js';
import type { ModelProvider, ModelRequest, ModelTurn } from '../hosts.js';

export class ScriptedModel implements ModelProvider {
  private next = 0;

  constructor(private readonly turns: ModelTurn[]) {}

  async complete(_req: ModelRequest): Promise<ModelTurn> {
    const turn = this.turns[this.next];
    if (turn === undefined) {
      throw new EngineError(
        'invalid_input',
        `ScriptedModel is exhausted after ${this.turns.length} turn(s)`,
        'Script as many turns as the agent loop will request, in order.',
      );
    }
    this.next++;
    return turn;
  }
}
