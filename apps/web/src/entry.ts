import { Effect, Layer } from "effect";
import { Runtime } from "foldkit";
import { appRoot } from "@mizook/ui/app-root";

import { kit } from "./kit.ts";
import { Message, Model, init, subscriptions, update, view } from "./main.ts";
import { startServiceWorker } from "./pwa.ts";
import { layer as chatSyncLayer } from "./sync.ts";
import "@pierre/words/styles.css";
import "./styles.css";

const start = Effect.gen(function* () {
  const container = yield* appRoot;
  const application = Runtime.makeApplication({
    Model,
    init,
    update,
    view,
    subscriptions,
    container,
    resources: Layer.merge(kit.layer(container), chatSyncLayer),
    routing: {
      onUrlRequest: (request) => Message.ClickedLink({ request }),
      onUrlChange: (url) => Message.ChangedUrl({ url }),
    },
    devTools: { Message },
  });

  Runtime.run(application);
  startServiceWorker();
});

Effect.runFork(start);
