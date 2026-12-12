import { createElement } from "react";
import {
  defineBrowserIntegration,
  type IntegrationGuideField,
  type IntegrationGuideGroupSource,
  type IntegrationSetupGuide,
  type IntegrationSetupVariant,
} from "../browser-contracts.js";
import {
  FEISHU_EVENTS_PATH,
  FEISHU_MENTION_EVENT,
  FeishuTriggerFilterSchema,
  type FeishuDomain,
} from "./internal/contracts.js";

/** A neutral chat glyph; Hub does not ship third-party logos for this integration. */
function FeishuGlyph({ className }: { readonly className?: string }) {
  return createElement(
    "svg",
    {
      viewBox: "0 0 24 24",
      className: className ?? "size-4.5",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 1.75,
      strokeLinecap: "round",
      strokeLinejoin: "round",
      "aria-hidden": "true",
    },
    createElement("path", {
      d: "M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v8a2.5 2.5 0 0 1-2.5 2.5H10l-4.5 4v-4h0A1.5 1.5 0 0 1 4 14.5Z",
    }),
    createElement("path", { d: "M8.5 9.5h7M8.5 12.5h4" }),
  );
}

const PORTALS: Readonly<Record<FeishuDomain, { readonly name: string; readonly href: string }>> = {
  feishu: { name: "Feishu Open Platform", href: "https://open.feishu.cn/app" },
  lark: { name: "Lark Developer", href: "https://open.larksuite.com/app" },
};

const FIELDS: readonly IntegrationGuideField[] = [
  {
    name: "appId",
    label: "App ID",
    kind: "text",
    description: "Starts with cli_",
    identifier: "appId",
    required: "Enter the App ID",
  },
  {
    name: "appSecret",
    label: "App Secret",
    kind: "secret",
    required: "Enter the App Secret",
  },
  {
    name: "verificationToken",
    label: "Verification Token",
    kind: "secret",
    required: "Enter the Verification Token",
  },
  {
    name: "encryptKey",
    label: "Encrypt Key",
    kind: "secret",
    required: "Enter the Encrypt Key",
  },
];

function credentialsGroup(domain: FeishuDomain): IntegrationGuideGroupSource {
  const portal = PORTALS[domain];
  return {
    id: "credentials",
    steps: [
      {
        segments: [
          { kind: "text", value: "In " },
          { kind: "link", value: portal.name, href: portal.href },
          { kind: "text", value: ", create a " },
          { kind: "term", value: "Custom App" },
          { kind: "text", value: " and add the " },
          { kind: "term", value: "Bot" },
          { kind: "text", value: " feature." },
        ],
      },
      {
        segments: [
          { kind: "text", value: "Under " },
          { kind: "term", value: "Permissions & Scopes" },
          { kind: "text", value: ", add:" },
        ],
        permissions: [
          {
            name: "im:message.group_at_msg:readonly",
            access: "Read messages that mention the bot",
          },
          { name: "im:message:send_as_bot", access: "Send messages as the bot" },
        ],
      },
      {
        segments: [
          { kind: "text", value: "Under " },
          { kind: "term", value: "Events & Callbacks → Encryption Strategy" },
          { kind: "text", value: ", set an " },
          { kind: "term", value: "Encrypt Key" },
          { kind: "text", value: ". Then send events to this " },
          { kind: "term", value: "Request URL" },
          { kind: "text", value: " and subscribe to:" },
        ],
        urls: ["events"],
        events: ["im.message.receive_v1"],
      },
      {
        segments: [
          {
            kind: "text",
            value: "Publish an app version so the scopes take effect, then copy the ",
          },
          { kind: "term", value: "App ID" },
          { kind: "text", value: ", " },
          { kind: "term", value: "App Secret" },
          { kind: "text", value: ", " },
          { kind: "term", value: "Verification Token" },
          { kind: "text", value: ", and " },
          { kind: "term", value: "Encrypt Key" },
          { kind: "text", value: "." },
        ],
      },
    ],
    fields: FIELDS,
  };
}

function guide(domain: FeishuDomain): IntegrationSetupGuide {
  const portal = PORTALS[domain];
  return {
    provider: "feishu",
    name: domain === "lark" ? "Lark" : "Feishu",
    summary: "Runs triggers when someone mentions your bot in a group chat, and replies there",
    portal: { label: `Open ${portal.name}`, href: portal.href },
    formTitle: `Paste from ${portal.name}`,
    summaryLabels: { identity: "App", connections: "Tenants" },
    environmentVariables: [
      "FEISHU_DOMAIN",
      "FEISHU_APP_ID",
      "FEISHU_APP_SECRET",
      "FEISHU_VERIFICATION_TOKEN",
      "FEISHU_ENCRYPT_KEY",
    ],
    urls: [{ key: "events", label: "Request URL", path: FEISHU_EVENTS_PATH }],
    savingContinues: false,
    actions: { save: "Verify and save", savePending: "Verifying…" },
    saveHint: "Save Hub first, then save the Request URL in the portal so its challenge succeeds",
    verifiedMessage: "The app and its bot were verified",
    requiresHttps: true,
    httpsRequirement: (origin) =>
      `Feishu delivers events only to a public HTTPS address, and Hub is at ${origin}`,
    receivesEvents: true,
    groups: [credentialsGroup(domain)],
  };
}

function buildConfiguration(domain: FeishuDomain): IntegrationSetupVariant["buildConfiguration"] {
  return (values, expectedVersion) => ({
    provider: "feishu",
    domain,
    appId: values["appId"] ?? "",
    appSecret: values["appSecret"] ?? "",
    verificationToken: values["verificationToken"] ?? "",
    encryptKey: values["encryptKey"] ?? "",
    ...(expectedVersion === undefined ? {} : { expectedVersion }),
  });
}

const FEISHU_SETUP_VARIANTS: readonly IntegrationSetupVariant[] = [
  {
    id: "feishu",
    label: "Feishu",
    guide: guide("feishu"),
    buildConfiguration: buildConfiguration("feishu"),
  },
  {
    id: "lark",
    label: "Lark",
    guide: guide("lark"),
    buildConfiguration: buildConfiguration("lark"),
  },
];

export const feishuBrowserIntegration = defineBrowserIntegration({
  id: "feishu",
  label: "Feishu",
  resourceNoun: "Chat",
  glyph: FeishuGlyph,
  setup: {
    defaultVariantId: "feishu",
    variants: FEISHU_SETUP_VARIANTS,
    selectVariant: (identifiers) => (identifiers["domain"] === "lark" ? "lark" : "feishu"),
    supportsOrgConnect: () => false,
  },
  triggers: {
    events: [FEISHU_MENTION_EVENT],
    filterSchema: FeishuTriggerFilterSchema,
  },
});
