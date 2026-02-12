export interface ClaudeInitEvent {
  type: "system";
  subtype: "init";
  cwd: string;
  session_id: string;
  tools: string[];
  model: string;
  permissionMode: string;
}

export interface ClaudeAssistantEvent {
  type: "assistant";
  message: {
    id: string;
    role: "assistant";
    model: string;
    content: Array<
      | { type: "text"; text: string }
      | { type: "tool_use"; id: string; name: string; input: unknown }
    >;
    stop_reason: string | null;
  };
  session_id: string;
}

export interface ClaudeUserEvent {
  type: "user";
  message: {
    role: "user";
    content: Array<{
      tool_use_id: string;
      type: "tool_result";
      content: string;
      is_error: boolean;
    }>;
  };
  session_id: string;
}

export interface ClaudeStreamEvent {
  type: "stream_event";
  event:
    | { type: "message_start"; message: unknown }
    | { type: "content_block_start"; index: number; content_block: unknown }
    | {
        type: "content_block_delta";
        index: number;
        delta:
          | { type: "text_delta"; text: string }
          | { type: "input_json_delta"; partial_json: string };
      }
    | { type: "content_block_stop"; index: number }
    | { type: "message_delta"; delta: unknown; usage: unknown }
    | { type: "message_stop" };
  session_id: string;
}

export interface ClaudeResultEvent {
  type: "result";
  subtype: "success" | "error";
  is_error: boolean;
  duration_ms: number;
  num_turns: number;
  result: string;
  session_id: string;
  total_cost_usd: number;
}

export type ClaudeStreamJsonEvent =
  | ClaudeInitEvent
  | ClaudeAssistantEvent
  | ClaudeUserEvent
  | ClaudeStreamEvent
  | ClaudeResultEvent;
