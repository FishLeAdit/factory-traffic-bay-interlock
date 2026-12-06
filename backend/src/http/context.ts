import type { EngineRegistry } from '../app/engineRegistry.js';
import type { JunctionActor } from '../app/junctionActor.js';
import type { SimulatedController } from '../infra/controller/SimulatedController.js';
import { presentJunction, type JunctionView } from './presenter.js';

export interface ServerDeps {
  registry: EngineRegistry;
  controller: SimulatedController;
}

/** What route modules need: the engine, the simulator, and one way to render a junction. */
export interface HttpContext extends ServerDeps {
  present(actor: JunctionActor): JunctionView;
}

export function makeContext(deps: ServerDeps): HttpContext {
  return {
    ...deps,
    present: (actor) => presentJunction(actor, deps.controller, deps.registry.now()),
  };
}
