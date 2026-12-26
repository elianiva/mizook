import { Config, ConfigProvider, Context, Effect, Layer, Redacted } from "effect";

const NOBODY_ALLOWED = "";
const NO_DAILY_BUDGET_LIMIT = 0;

const AppConfig = Config.all({
  botToken: Config.Redacted("BOT_TOKEN"),
  webhookSecret: Config.Redacted("MIZOOK_WEBHOOK_SECRET"),
  apiKey: Config.Redacted("OPENCODE_API_KEY"),
  allowedUserIds: Config.withDefault(Config.String("TELEGRAM_ALLOWED_USER_IDS"), NOBODY_ALLOWED),
  botUsername: Config.withDefault(Config.String("BOT_USERNAME"), "mizook"),
  agentName: Config.withDefault(Config.String("AGENT_NAME"), "Mizook"),
  instructions: Config.withDefault(Config.String("INSTRUCTIONS"), ""),
  model: Config.withDefault(Config.String("MODEL"), "deepseek-v4.1-flash"),
  summaryModel: Config.withDefault(Config.String("SUMMARY_MODEL"), "deepseek-v4.1-flash"),
  timezone: Config.withDefault(Config.String("TIMEZONE"), "Asia/Jakarta"),
  publicUrl: Config.withDefault(Config.String("PUBLIC_URL"), ""),
  budgetDaily: Config.withDefault(Config.Number("BUDGET_DAILY"), NO_DAILY_BUDGET_LIMIT),
  executorUrl: Config.withDefault(Config.String("EXECUTOR_URL"), ""),
  executorToken: Config.withDefault(Config.Redacted("EXECUTOR_TOKEN"), Redacted.make("")),
  searchProviders: Config.withDefault(Config.String("SEARCH_PROVIDERS"), "parallel,exa"),
  parallelKey: Config.withDefault(Config.Redacted("PARALLEL_API_KEY"), Redacted.make("")),
  exaKey: Config.withDefault(Config.Redacted("EXA_API_KEY"), Redacted.make("")),
  githubToken: Config.withDefault(Config.Redacted("GH_NOTIFICATIONS_TOKEN"), Redacted.make("")),
  ampToken: Config.withDefault(Config.Redacted("AMP_TOKEN"), Redacted.make("")),
});

export class Settings extends Context.Service<
  Settings,
  {
    readonly botToken: Redacted.Redacted<string>;
    readonly webhookSecret: Redacted.Redacted<string>;
    readonly apiKey: Redacted.Redacted<string>;
    readonly allowedUserIds: ReadonlySet<string>;
    readonly botUsername: string;
    readonly agentName: string;
    readonly instructions: string;
    readonly model: string;
    readonly summaryModel: string;
    readonly timezone: string;
    readonly publicUrl: string;
    readonly budgetDaily: number;
    readonly executorUrl: string;
    readonly executorToken: Redacted.Redacted<string>;
    readonly searchProviders: ReadonlyArray<string>;
    readonly searchKeys: Readonly<Record<string, Redacted.Redacted<string>>>;
    readonly githubToken: Redacted.Redacted<string>;
    readonly ampToken: Redacted.Redacted<string>;
  }
>()("mizook/Settings") {
  static readonly layer = Layer.effect(
    Settings,
    Effect.gen(function* () {
      const config = yield* AppConfig;
      const allowedUserIds = new Set(config.allowedUserIds.split(/[\s,]+/).filter(Boolean));
      return Settings.of({
        ...config,
        allowedUserIds,
        searchProviders: config.searchProviders.split(/[\s,]+/).filter(Boolean),
        searchKeys: { parallel: config.parallelKey, exa: config.exaKey },
      });
    }),
  );
}

/** The settings of an install. Alchemy passes an unset variable as "", which counts as unset. */
export const settingsFrom = (env: object) =>
  Settings.layer.pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown(
          Object.fromEntries(Object.entries(env).filter(([, value]) => value !== "")),
        ),
      ),
    ),
  );
