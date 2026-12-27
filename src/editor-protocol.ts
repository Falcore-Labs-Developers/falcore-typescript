/**
 * Editor protocol v1 (the sound-design façade): the 11 tools a host registers once so Catalyst can place and shape sounds in an editor.
 * Copied from Catalyst's `docs/client/deliverables/editor-protocol-v1.schema.json` (protocol falcore-editor-protocol, version 1.0.0). Register them with
 * `catalyst.tools.register(EDITOR_TOOLS, { capabilities: EDITOR_CAPABILITIES })`.
 *
 * @packageDocumentation
 */
import type { ToolDef } from "./resources.js";

export const EDITOR_PROTOCOL = "falcore-editor-protocol";
export const EDITOR_PROTOCOL_VERSION = "1.0.0";

/** Names of the façade tools, in the protocol's order. */
export const EDITOR_TOOL_NAMES = ["editor_get_state", "editor_place_sounds", "editor_set_gain", "editor_set_fades", "editor_crossfade", "editor_duck", "editor_mark_cues", "editor_remove_sounds", "editor_mute_sounds", "editor_undo", "editor_set_playhead"] as const;

/** The façade tool definitions (`name`, `description`, `input_schema`), as Catalyst publishes them. */
export const EDITOR_TOOLS: ToolDef[] = [
  {
    "name": "editor_get_state",
    "description": "Read what the editor shows now: video length, in/out marks, playhead, clips with ids, roles and levels, frame rate, sample rate, and where the analysed video sits on the sequence. Read-only.",
    "input_schema": {
      "type": "object",
      "properties": {},
      "additionalProperties": false
    }
  },
  {
    "name": "editor_place_sounds",
    "description": "Import the listed audio files and place each on an audio track at the given time, with trim, clip gain and fades. Times are seconds of the analysed video.",
    "input_schema": {
      "type": "object",
      "x-falcore-role": "place_sounds",
      "required": [
        "items"
      ],
      "additionalProperties": false,
      "properties": {
        "items": {
          "type": "array",
          "minItems": 1,
          "maxItems": 64,
          "items": {
            "type": "object",
            "required": [
              "track_id",
              "file_id",
              "kind",
              "start_seconds"
            ],
            "additionalProperties": false,
            "properties": {
              "track_id": {
                "type": "string",
                "description": "Catalyst trk_ id; keep it with the editor clip."
              },
              "file_id": {
                "type": "string",
                "description": "Catalyst file id; its download URL is in tool_call.files."
              },
              "kind": {
                "type": "string",
                "enum": [
                  "ambience",
                  "foley",
                  "hard_sfx",
                  "transition",
                  "music"
                ]
              },
              "lane": {
                "type": "string",
                "description": "Catalyst lane name, e.g. hard_sfx_track_1; one editor audio track per lane."
              },
              "start_seconds": {
                "type": "number",
                "minimum": 0,
                "description": "Media time where the trimmed clip begins."
              },
              "trim_start_seconds": {
                "type": "number",
                "minimum": 0,
                "default": 0
              },
              "trim_end_seconds": {
                "type": "number",
                "minimum": 0,
                "default": 0
              },
              "visible_seconds": {
                "type": "number",
                "minimum": 0
              },
              "gain_db": {
                "type": "number",
                "minimum": -96,
                "maximum": 24,
                "default": 0
              },
              "fade_in_seconds": {
                "type": "number",
                "minimum": 0,
                "default": 0
              },
              "fade_out_seconds": {
                "type": "number",
                "minimum": 0,
                "default": 0
              }
            }
          }
        }
      }
    }
  },
  {
    "name": "editor_set_gain",
    "description": "Set or adjust the clip gain, in dB, of placed sounds.",
    "input_schema": {
      "type": "object",
      "required": [
        "track_ids",
        "db"
      ],
      "additionalProperties": false,
      "properties": {
        "track_ids": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "minItems": 1
        },
        "db": {
          "type": "number",
          "minimum": -96,
          "maximum": 24
        },
        "mode": {
          "type": "string",
          "enum": [
            "set",
            "adjust"
          ],
          "default": "set"
        }
      }
    }
  },
  {
    "name": "editor_set_fades",
    "description": "Add a fade in and/or a fade out at the edges of placed sounds.",
    "input_schema": {
      "type": "object",
      "required": [
        "track_ids"
      ],
      "additionalProperties": false,
      "properties": {
        "track_ids": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "minItems": 1
        },
        "fade_in_seconds": {
          "type": "number",
          "minimum": 0
        },
        "fade_out_seconds": {
          "type": "number",
          "minimum": 0
        }
      }
    }
  },
  {
    "name": "editor_crossfade",
    "description": "Put constant-power crossfades between overlapping clips, either the listed ones or every overlapping ambience bed.",
    "input_schema": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "track_ids": {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        "auto": {
          "type": "string",
          "enum": [
            "ambience"
          ]
        }
      }
    }
  },
  {
    "name": "editor_duck",
    "description": "Lower music and ambience clips while dialogue or hard effects play, using volume keyframes.",
    "input_schema": {
      "type": "object",
      "required": [
        "under"
      ],
      "additionalProperties": false,
      "properties": {
        "under": {
          "type": "string",
          "enum": [
            "dialogue",
            "hard_sfx"
          ]
        },
        "reduce_db": {
          "type": "number",
          "minimum": 0,
          "maximum": 40,
          "default": 10
        },
        "fade_seconds": {
          "type": "number",
          "minimum": 0,
          "maximum": 5,
          "default": 0.5
        },
        "targets": {
          "type": "array",
          "items": {
            "type": "string"
          }
        }
      }
    }
  },
  {
    "name": "editor_mark_cues",
    "description": "Add timeline markers for review. Times are seconds of the analysed video.",
    "input_schema": {
      "type": "object",
      "required": [
        "markers"
      ],
      "additionalProperties": false,
      "properties": {
        "markers": {
          "type": "array",
          "maxItems": 200,
          "items": {
            "type": "object",
            "required": [
              "seconds",
              "name"
            ],
            "additionalProperties": false,
            "properties": {
              "seconds": {
                "type": "number",
                "minimum": 0
              },
              "name": {
                "type": "string",
                "maxLength": 120
              },
              "comment": {
                "type": "string",
                "maxLength": 500
              },
              "color": {
                "type": "string"
              }
            }
          }
        }
      }
    }
  },
  {
    "name": "editor_remove_sounds",
    "description": "Remove placed sounds from the timeline.",
    "input_schema": {
      "type": "object",
      "required": [
        "track_ids"
      ],
      "additionalProperties": false,
      "properties": {
        "track_ids": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "minItems": 1
        }
      }
    }
  },
  {
    "name": "editor_mute_sounds",
    "description": "Mute or unmute placed sounds.",
    "input_schema": {
      "type": "object",
      "required": [
        "track_ids",
        "muted"
      ],
      "additionalProperties": false,
      "properties": {
        "track_ids": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "minItems": 1
        },
        "muted": {
          "type": "boolean"
        }
      }
    }
  },
  {
    "name": "editor_undo",
    "description": "Undo the last edits made through these tools.",
    "input_schema": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "steps": {
          "type": "integer",
          "minimum": 1,
          "maximum": 50,
          "default": 1
        }
      }
    }
  },
  {
    "name": "editor_set_playhead",
    "description": "Move the playhead to a time in the analysed video.",
    "input_schema": {
      "type": "object",
      "required": [
        "seconds"
      ],
      "additionalProperties": false,
      "properties": {
        "seconds": {
          "type": "number",
          "minimum": 0
        }
      }
    }
  }
];

/** The capabilities the protocol asks you to register with: several calls per turn, at most 16. */
export const EDITOR_CAPABILITIES = { multi_call: true, max_calls: 16 } as const;
