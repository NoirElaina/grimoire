---
title: SSE 流式响应
sidebarTitle: SSE 流式响应
---

# SSE 流式响应

在大模型对话和 Agent 产品里，一次推理动辄耗时十几秒甚至几分钟。如果等全部生成完再一次性返回 HTTP JSON，用户盯着白屏几秒钟就会关掉页面。**SSE（Server-Sent Events）**天生契合“一次请求、服务端持续推增量”的模型：LLM Token 逐字吐出、Agent 思考阶段切换、工具调用开始与结果回传、长任务进度更新，都能在一条标准 HTTP 连接上丝滑完成。

什么时候该用 SSE，什么时候该用 WebSocket？边界很清楚：只要客户端在流式响应期间不需要高频主动给服务端发消息，**优先用 SSE**（基于纯 HTTP，天然过网关、易鉴权、代码简单）；只有遇到双向高频互动、协同编辑、房间广播或游戏状态同步时，才上 WebSocket。

## SSE 帧协议与推荐事件设计

SSE 底层并不是什么神秘的二进制协议，它只是服务端在 `Content-Type: text/event-stream; charset=utf-8` 响应流里源源不断输出的纯文本帧，规则只有四条：
- 每条事件必须以**一个空行（`\n\n`）**结尾，客户端靠空行切帧——漏了空行前端就会一直死等。
- `event:` 指定事件名（缺省为 `message`），`data:` 携带数据载荷（多行 `data:` 会被客户端用 `\n` 自动拼成一块）。
- 以冒号开头的行（如 `: ping\n\n`）是注释帧，浏览器会自动忽略，工程上专门用来发**保活心跳**，防止中间代理或负载均衡因长时间无数据掐断连接。

做 Agent 流式接口时，千万不要偷懒只推一坨纯文本 `data: 正在生成...`，一旦后续要展示“正在调用哪个工具”“哪一步报错了”，前后端就会彻底失控。建议从第一天起就把事件协议拆清楚：

| 事件名 | 载荷示例 | 前端消费用途 |
| --- | --- | --- |
| `message_start` | `{"messageId":"msg_001"}` | 创建一条新的助手消息气泡 |
| `status` | `{"phase":"thinking"}` | 切换顶部状态条（`thinking` / `tool` / `finalizing`） |
| `delta` | `{"text":"正在查询订单"}` | 追加流式文本增量 |
| `tool_start` | `{"toolCallId":"tool_001","toolName":"queryOrder"}` | 在工具时间线上插入“执行中”节点 |
| `tool_result` | `{"toolCallId":"tool_001","output":"订单已发货"}` | 更新对应工具节点的执行结果 |
| `error` | `{"message":"模型服务暂时不可用"}` | 在流内体面提示错误，而不是悄悄断流 |
| `done` | `{}` | 显式宣告正常结束（切忌让前端靠连接关闭去猜是否成功） |

## 前端实现：为什么选 `fetch + ReadableStream` 而不是 `EventSource`？

浏览器原生提供了 `EventSource` API，但它有个致命局限：**只支持 `GET` 请求，不支持传 `POST` JSON Body，也不能自定义 `Authorization: Bearer ...` 请求头**（鉴权只能靠 Cookie）。因此 `EventSource` 仅适合简单的通知流；而聊天与 Agent 接口通常要传 `sessionId`、历史消息和模型参数，工程上几乎清一色采用 **`fetch + ReadableStream`** 自己按空行拆帧。

把前端封装成独立的流式客户端模块（不要把读流逻辑散落在页面组件里）：

```ts
type StreamEvent =
  | { event: 'message_start'; data: { messageId: string } }
  | { event: 'delta'; data: { text: string } }
  | { event: 'status'; data: { phase: 'thinking' | 'tool' | 'finalizing' } }
  | { event: 'tool_start'; data: { toolCallId: string; toolName: string } }
  | { event: 'tool_result'; data: { toolCallId: string; output: string } }
  | { event: 'error'; data: { message: string } }
  | { event: 'done'; data: Record<string, never> }

function parseSseFrame(frame: string): { event: string; data: string } | null {
  let event = 'message'
  const dataLines: string[] = []

  for (const line of frame.replace(/\r\n/g, '\n').split('\n')) {
    if (!line || line.startsWith(':')) continue

    const separatorIndex = line.indexOf(':')
    const field = separatorIndex === -1 ? line : line.slice(0, separatorIndex)
    const rawValue = separatorIndex === -1 ? '' : line.slice(separatorIndex + 1)
    const value = rawValue.startsWith(' ') ? rawValue.slice(1) : rawValue

    if (field === 'event') event = value
    if (field === 'data') dataLines.push(value)
  }

  return dataLines.length === 0 ? null : { event, data: dataLines.join('\n') }
}

export async function streamChat(
  input: {
    sessionId: string
    message: string
    messages: Array<{ role: 'user' | 'assistant'; content: string }>
  },
  options: { token: string; signal?: AbortSignal; onEvent: (event: StreamEvent) => void }
) {
  const response = await fetch('/api/chat/stream', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${options.token}`
    },
    body: JSON.stringify(input),
    signal: options.signal
  })

  if (!response.ok || !response.body) {
    throw new Error(`stream failed: ${response.status}`)
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''

  while (true) {
    const { done, value } = await reader.read()
    if (done) break

    buffer += decoder.decode(value, { stream: true })
    const frames = buffer.split(/\r?\n\r?\n/)
    buffer = frames.pop() ?? ''

    for (const frame of frames) {
      const parsed = parseSseFrame(frame)
      if (!parsed) continue

      const event = { event: parsed.event, data: JSON.parse(parsed.data) } as StreamEvent
      options.onEvent(event)

      if (event.event === 'error') throw new Error(event.data.message)
      if (event.event === 'done') {
        await reader.cancel()
        return
      }
    }
  }
}
```

这里有三个决定稳定性的底层细节：
1. **`decoder.decode(value, { stream: true })`**：TCP 分包可能刚好把一个 3 字节的中文 UTF-8 字符从中间劈开，开启 `stream: true` 后，`TextDecoder` 会自动缓存末尾不完整的字节，等下一个 chunk 到了再拼接解码，彻底杜绝乱码。
2. **`buffer = frames.pop() ?? ''`**：同样因为网络分包，末尾那一段可能是不完整的半帧，必须用 `pop()` 留回 `buffer` 等下次拼完再解析。
3. **`AbortController` 与 `AbortSignal`**：在 React/Vue 组件里通过 `useRef<AbortController>()` 保存控制器并传入 `options.signal`，用户点“停止生成”时调用 `controller.abort()`，既立刻中断前端读流，也会关闭底层 TCP 连接通知后端停止继续烧模型 Token。

## 后端实现：Spring Boot 写响应流与 `SseEmitter`

在 Spring Boot 后端，输出 SSE 主要有两种写法：**直接操作 `HttpServletResponse` 的 `PrintWriter`**，或者使用 Spring MVC 提供的 **`SseEmitter`**。

直接写响应流对底层格式、心跳和即时 `flush()` 的掌控力最强。设计时要把 Web 层、SSE 协议层和 Agent 业务层彻底解耦：

- **`SseWriter`**：专门封装协议格式化，每次写完必须显式调用 `writer.flush()`，否则数据会憋在 JVM 缓冲区里根本发不出去。
- **`AgentStreamListener` & `AgentRunner`**：纯业务回调接口（`onToken`、`onStatus`、`onToolStart`、`onToolResult`），**严禁依赖任何 Servlet/HTTP 类**，这样 Agent 核心逻辑既能接 SSE，也能接 WebSocket 或命令行单测。
- **`ChatController`**：只管设置关键 HTTP 响应头——`Content-Type: text/event-stream; charset=utf-8`、`Cache-Control: no-cache`、`Connection: keep-alive` 以及告诉 Nginx 别缓冲的 `X-Accel-Buffering: no`。
- **`ChatStreamService`**：桥接 `AgentRunner` 与 `SseWriter`，并起一个 `ScheduledExecutorService` 每 15 秒推送 `: ping` 心跳（在 `finally` 里务必 `shutdownNow()` 防止线程泄漏）；发生异常时先推 `event: error` 给前端再结束。

```java
@Component
public class SseWriter {
    private final ObjectMapper objectMapper;

    public SseWriter(ObjectMapper objectMapper) {
        this.objectMapper = objectMapper;
    }

    public synchronized void writeEvent(PrintWriter writer, String event, Object data) throws IOException {
        writer.write("event: " + event + "\n");
        writer.write("data: " + objectMapper.writeValueAsString(data) + "\n\n");
        writer.flush();
    }

    public synchronized void writeHeartbeat(PrintWriter writer) {
        writer.write(": ping\n\n");
        writer.flush();
    }
}
```

（注意这里给 `SseWriter` 的写方法加上了 `synchronized`，因为定时心跳线程和主推理线程会并发往同一个 `PrintWriter` 写数据，不加锁可能把 `: ping` 穿插到某条 JSON 的中间把帧写花。）

```java
@RestController
@RequestMapping("/api/chat")
public class ChatController {
    private final ChatStreamService chatStreamService;

    public ChatController(ChatStreamService chatStreamService) {
        this.chatStreamService = chatStreamService;
    }

    @PostMapping(value = "/stream", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    public void stream(@RequestBody ChatRequest request, HttpServletResponse response) throws IOException {
        response.setCharacterEncoding(StandardCharsets.UTF_8.name());
        response.setContentType("text/event-stream; charset=utf-8");
        response.setHeader("Cache-Control", "no-cache");
        response.setHeader("Connection", "keep-alive");
        response.setHeader("X-Accel-Buffering", "no");

        chatStreamService.stream(request, response.getWriter());
    }
}
```

如果你更偏好异步非阻塞的 Spring MVC 风格（不想让 Tomcat 工作线程一直挂在流上），可以使用 **`SseEmitter`**：

```java
@PostMapping(value = "/stream", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
public SseEmitter stream(@RequestBody ChatRequest request) {
    SseEmitter emitter = new SseEmitter(0L); // 0L 表示不设默认 30 秒超时

    taskExecutor.execute(() -> {
        try {
            emitter.send(SseEmitter.event().name("delta").data(Map.of("text", "hello")));
            emitter.send(SseEmitter.event().name("done").data(Map.of()));
            emitter.complete();
        } catch (Exception exception) {
            emitter.completeWithError(exception);
        }
    });

    return emitter;
}
```

`SseEmitter` 底层借助 Servlet 3.0+ 的异步上下文（`AsyncContext`），能立刻释放 Tomcat HTTP 线程，把推送交给独立线程池 `taskExecutor`，也不用自己手拼 `event:` 和 `data:` 文本；但在精细控制心跳、底层写入异常和代理兼容时，不如直接写响应流直观。

## Nginx 代理层：为什么本地流式正常、一上线就卡成一整块？

生产环境 90% 的“SSE 不流式、憋半天一次性全蹦出来”问题，都不是业务代码写错了，而是**反向代理把响应缓冲了**。在 Nginx 里针对流式路由必须专门配齐这几项：

```nginx
location /api/chat/stream {
    proxy_pass http://app;
    proxy_http_version 1.1;
    proxy_set_header Connection '';
    proxy_buffering off;
    chunked_transfer_encoding on;
    proxy_read_timeout 3600s;
}
```

逐条解释每个指令的作用：`proxy_http_version 1.1` 和清空 `Connection` 头保证上游走 HTTP/1.1 长连接；**`proxy_buffering off`**（配合后端的 `X-Accel-Buffering: no`）关闭 Nginx 响应缓冲，让后端每 `flush` 一帧就立刻透传给浏览器；`chunked_transfer_encoding on` 开启分块传输；`proxy_read_timeout 3600s` 把默认 60 秒读超时拉长，避免慢思考模型或长耗时工具把连接提前掐死。
