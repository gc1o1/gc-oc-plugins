// Shared RPC contract between the server plugin and the TUI plugin. The
// definition object is plain data (JSON-Schema value schemas), so this module
// has no runtime dependency on the host.

export const RPC_ID = "context-zip"

export interface RpcTargetInfo {
  displayId: number
  batchNo: number
  topic: string
  sourceTokens: number
  resultTokens: number
  elapsedMs?: number
  grouped: boolean
}

export interface RpcModelThreshold {
  model: string
  nudgeFloor: string
  nudgeCeiling: string
}

/** One generic Settings row (src/ui/settingsmap.ts catalog). */
export interface RpcSettingInfo {
  key: string
  label: string
  description: string
  kind: string
  value: string
  options?: string[]
  category: string
}

export interface RpcSnapshot {
  manual: boolean
  supersessionHints: boolean
  archiveSupersededReads: boolean
  staleReadCount: number
  archiveCount: number
  activeBlocks: number
  blockCount: number
  freedRecent: number
  freedAll: number
  context: {
    system: number
    schemas: number
    user: number
    assistant: number
    reasoning: number
    tools: number
    total: number
  }
  targets: RpcTargetInfo[]
  canCompress: boolean
  notification: string
  notificationType: string
  pluginEnabled: boolean
  blockedReason?: string
  nudgeFloor: string
  nudgeCeiling: string
  shrinkFloor: string
  models: RpcModelThreshold[]
  settings: RpcSettingInfo[]
}

export interface RpcArchiveEntryInfo {
  id: string
  kind: string
  reason: string
  tool: string
  path?: string
  chars: number
  dropped?: boolean
}

export interface RpcNotifyData {
  title?: string
  message: string
  variant: "info" | "success" | "warning" | "error"
  duration?: number
}

const STRING = { type: "string" } as const
const NUMBER = { type: "number" } as const
const BOOLEAN = { type: "boolean" } as const

export function rpcDefinition() {
  return {
    id: RPC_ID,
    methods: {
      command: {
        input: {
          type: "object",
          properties: { sessionID: STRING, name: STRING, text: STRING },
          required: ["sessionID", "name", "text"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: { report: STRING },
          required: ["report"],
          additionalProperties: false,
        },
      },
      snapshot: {
        input: {
          type: "object",
          properties: { sessionID: STRING },
          required: ["sessionID"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            manual: BOOLEAN,
            supersessionHints: BOOLEAN,
            archiveSupersededReads: BOOLEAN,
            staleReadCount: NUMBER,
            archiveCount: NUMBER,
            activeBlocks: NUMBER,
            blockCount: NUMBER,
            freedRecent: NUMBER,
            freedAll: NUMBER,
            context: {
              type: "object",
              properties: {
                system: NUMBER,
                user: NUMBER,
                assistant: NUMBER,
                tools: NUMBER,
                total: NUMBER,
              },
              required: ["system", "user", "assistant", "tools", "total"],
              additionalProperties: false,
            },
            targets: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  displayId: NUMBER,
                  batchNo: NUMBER,
                  topic: STRING,
                  sourceTokens: NUMBER,
                  resultTokens: NUMBER,
                  elapsedMs: NUMBER,
                  grouped: BOOLEAN,
                },
                required: ["displayId", "batchNo", "topic", "sourceTokens", "resultTokens", "grouped"],
                additionalProperties: false,
              },
            },
            canCompress: BOOLEAN,
            notification: STRING,
            notificationType: STRING,
            pluginEnabled: BOOLEAN,
            blockedReason: STRING,
            nudgeFloor: STRING,
            nudgeCeiling: STRING,
            shrinkFloor: STRING,
            models: {
              type: "array",
              items: {
                type: "object",
                properties: { model: STRING, nudgeFloor: STRING, nudgeCeiling: STRING },
                required: ["model", "nudgeFloor", "nudgeCeiling"],
                additionalProperties: false,
              },
            },
            settings: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  key: STRING,
                  label: STRING,
                  description: STRING,
                  kind: STRING,
                  value: STRING,
                  options: { type: "array", items: STRING },
                  category: STRING,
                },
                required: ["key", "label", "description", "kind", "value", "category"],
                additionalProperties: false,
              },
            },
          },
          required: [
            "manual",
            "supersessionHints",
            "archiveSupersededReads",
            "staleReadCount",
            "archiveCount",
            "activeBlocks",
            "blockCount",
            "freedRecent",
            "freedAll",
            "context",
            "targets",
            "canCompress",
            "nudgeFloor",
            "nudgeCeiling",
            "shrinkFloor",
            "models",
            "notification",
            "notificationType",
            "pluginEnabled",
            "settings",
          ],
          additionalProperties: false,
        },
      },
      setManual: {
        input: {
          type: "object",
          properties: { sessionID: STRING, enabled: BOOLEAN },
          required: ["sessionID", "enabled"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: { manual: BOOLEAN },
          required: ["manual"],
          additionalProperties: false,
        },
      },
      setSupersession: {
        input: {
          type: "object",
          properties: { sessionID: STRING, enabled: BOOLEAN },
          required: ["sessionID", "enabled"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: { supersessionHints: BOOLEAN },
          required: ["supersessionHints"],
          additionalProperties: false,
        },
      },
      setArchive: {
        input: {
          type: "object",
          properties: { sessionID: STRING, enabled: BOOLEAN },
          required: ["sessionID", "enabled"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: { archiveSupersededReads: BOOLEAN },
          required: ["archiveSupersededReads"],
          additionalProperties: false,
        },
      },
      setNotification: {
        input: {
          type: "object",
          properties: { level: STRING, channel: STRING },
          required: ["level", "channel"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: { notification: STRING, notificationType: STRING },
          required: ["notification", "notificationType"],
          additionalProperties: false,
        },
      },
      setThreshold: {
        input: {
          type: "object",
          properties: { sessionID: STRING, kind: STRING, model: STRING, value: STRING },
          required: ["sessionID", "kind", "value"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            nudgeFloor: STRING,
            nudgeCeiling: STRING,
            shrinkFloor: STRING,
            models: {
              type: "array",
              items: {
                type: "object",
                properties: { model: STRING, nudgeFloor: STRING, nudgeCeiling: STRING },
                required: ["model", "nudgeFloor", "nudgeCeiling"],
                additionalProperties: false,
              },
            },
          },
          required: ["nudgeFloor", "nudgeCeiling", "shrinkFloor", "models"],
          additionalProperties: false,
        },
      },
      setSetting: {
        input: {
          type: "object",
          properties: { sessionID: STRING, key: STRING, value: STRING },
          required: ["sessionID", "key", "value"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: { key: STRING, value: STRING },
          required: ["key", "value"],
          additionalProperties: false,
        },
      },
      storeList: {
        input: {
          type: "object",
          properties: { sessionID: STRING, query: STRING },
          required: ["sessionID"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            entries: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: STRING,
                  kind: STRING,
                  reason: STRING,
                  tool: STRING,
                  path: STRING,
                  chars: NUMBER,
                  dropped: BOOLEAN,
                },
                required: ["id", "kind", "reason", "tool", "chars"],
                additionalProperties: false,
              },
            },
          },
          required: ["entries"],
          additionalProperties: false,
        },
      },
      storeGet: {
        input: {
          type: "object",
          properties: { sessionID: STRING, id: STRING },
          required: ["sessionID", "id"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            found: BOOLEAN,
            id: STRING,
            kind: STRING,
            reason: STRING,
            tool: STRING,
            path: STRING,
            callID: STRING,
            chars: NUMBER,
            madeAt: NUMBER,
            dropped: BOOLEAN,
            text: STRING,
            blockNo: NUMBER,
            mode: STRING,
            topic: STRING,
            sourceTokens: NUMBER,
            resultTokens: NUMBER,
            summary: STRING,
          },
          required: ["found"],
          additionalProperties: false,
        },
      },
      gc: {
        input: {
          type: "object",
          properties: {
            liveIds: { type: "array", items: STRING },
          },
          required: [],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: { removedSessions: NUMBER, removedDirs: NUMBER, skipped: BOOLEAN },
          required: ["removedSessions", "removedDirs", "skipped"],
          additionalProperties: false,
        },
      },
    },
    events: {
      notify: {
        schema: {
          type: "object",
          properties: {
            title: STRING,
            message: STRING,
            variant: { type: "string", enum: ["info", "success", "warning", "error"] },
            duration: NUMBER,
          },
          required: ["message", "variant"],
          additionalProperties: false,
        },
      },
    },
  } as const
}
