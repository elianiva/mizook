import { ConfigProvider, Effect, Layer } from "effect";
import { Settings } from "../src/config.ts";
import { type AgentInfo, Agents, EMPTY_PROFILE, ProfileStore, Self } from "../src/host.ts";
import { News } from "../src/news.ts";

export const agentInfo = (
  own: Pick<AgentInfo, "id" | "slug" | "name"> & Partial<AgentInfo>,
): AgentInfo => ({
  role: "",
  persona: "",
  tools: undefined,
  doName: `agent:${own.id}`,
  isDefault: false,
  bound: [],
  created: 0,
  lastActive: 0,
  ...own,
});

export const fakeSelf = Layer.succeed(
  Self,
  agentInfo({ id: "a1", slug: "mizook", name: "Mizook", isDefault: true }),
);

export const fakeSettings = Settings.layer.pipe(
  Layer.provide(
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        BOT_TOKEN: "x",
        MIZOOK_WEBHOOK_SECRET: "x",
        OPENCODE_API_KEY: "x",
        PUBLIC_URL: "https://t.test",
      }),
    ),
  ),
);

/** News for an agent with no account to watch. */
export const noNews = Layer.succeed(News, {
  watching: [],
  start: Effect.void,
  stop: Effect.void,
  lookedAt: Effect.succeed(0),
  look: Effect.void,
  problems: Effect.succeed(""),
  untold: Effect.succeed([]),
  tell: () => Effect.void,
});

export const fakeAgents = (overrides: Partial<Agents["Service"]> = {}) =>
  Agents.of({
    all: Effect.succeed([]),
    bind: () => Effect.undefined,
    placeLabel: (place) => Effect.succeed(place),
    namePlace: () => Effect.void,
    createAgent: () => Effect.succeed({ ok: false, error: "no hub" }),
    updateAgent: () => Effect.succeed({ ok: false, error: "no hub" }),
    deleteAgent: () => Effect.succeed({ ok: false, error: "no hub" }),
    setAgentSetting: () => Effect.void,
    reloadAgent: () => Effect.void,
    ask: () => Effect.succeed(""),
    spendAll: Effect.succeed([]),
    ...overrides,
  });

export const fakeProfileStore = (overrides: Partial<ProfileStore["Service"]> = {}) =>
  ProfileStore.of({
    profile: Effect.succeed(EMPTY_PROFILE),
    updateProfile: () => Effect.succeed(EMPTY_PROFILE),
    ...overrides,
  });
