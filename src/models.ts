import type { Model, Api } from "@earendil-works/pi-ai";
import { createModels, type Models as PiModels } from "@earendil-works/pi-ai/models";
import { opencodeGoProvider } from "@earendil-works/pi-ai/providers/opencode-go";
import { Context, Effect, Layer, Redacted } from "effect";
import { Settings } from "./config.ts";
import { ModelNotFound } from "./errors.ts";

const PROVIDER = "opencode-go";

// Model ids saved by `/model` while Mizook ran on DeepSeek's own API.
const DEEPSEEK_IDS: Readonly<Record<string, string>> = { "deepseek-flash": "deepseek-v4.1-flash" };

export class Models extends Context.Service<
  Models,
  {
    readonly models: PiModels;
    readonly main: Model<Api>;
    readonly summary: Model<Api>;
  }
>()("mizook/Models") {
  static readonly layer = Layer.effect(
    Models,
    Effect.gen(function* () {
      const settings = yield* Settings;
      const authEnvFromSettings: Record<string, string> = {
        OPENCODE_API_KEY: Redacted.value(settings.apiKey),
      };
      const models = createModels({
        authContext: {
          env: async (name) => authEnvFromSettings[name],
          fileExists: async () => false,
        },
      });
      models.setProvider(opencodeGoProvider());

      const find = (id: string) => {
        const model = models.getModel(PROVIDER, DEEPSEEK_IDS[id] ?? id);
        return model
          ? Effect.succeed(model)
          : Effect.fail(new ModelNotFound({ provider: PROVIDER, model: id }));
      };
      const [main, summary] = yield* Effect.all([
        find(settings.model),
        find(settings.summaryModel),
      ]);
      return Models.of({ models, main, summary });
    }),
  );
}
