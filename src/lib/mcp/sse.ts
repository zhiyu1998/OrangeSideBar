export interface SseEvent {
  event: string
  data: string
}

/**
 * Consume an HTTP text/event-stream body and invoke `onEvent` for each dispatched SSE message.
 * Supports LF/CRLF line endings, comment lines (`:`), multi-line `data:` fields, and EOF flush.
 */
export async function consumeSseStream(
  stream: ReadableStream<Uint8Array>,
  onEvent: (ev: SseEvent) => void,
  signal?: AbortSignal
): Promise<void> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()

  let buffer = ''
  let eventName = 'message'
  let dataLines: string[] = []
  let hasFieldInBlock = false

  const dispatch = () => {
    if (!hasFieldInBlock && dataLines.length === 0) {
      eventName = 'message'
      return
    }
    if (dataLines.length > 0) {
      onEvent({
        event: eventName || 'message',
        data: dataLines.join('\n'),
      })
    }
    eventName = 'message'
    dataLines = []
    hasFieldInBlock = false
  }

  const processLine = (rawLine: string) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line === '') {
      dispatch()
      return
    }
    if (line.startsWith(':')) {
      return
    }

    const colonIndex = line.indexOf(':')
    let field: string
    let value: string
    if (colonIndex === -1) {
      field = line
      value = ''
    } else {
      field = line.slice(0, colonIndex)
      value = line.slice(colonIndex + 1)
      if (value.startsWith(' ')) {
        value = value.slice(1)
      }
    }

    hasFieldInBlock = true
    if (field === 'event') {
      eventName = value || 'message'
    } else if (field === 'data') {
      dataLines.push(value)
    }
  }

  try {
    for (;;) {
      if (signal?.aborted) {
        break
      }

      const { done, value } = await reader.read()
      if (done) {
        break
      }

      buffer += decoder.decode(value, { stream: true })

      let newlineIndex = buffer.indexOf('\n')
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex)
        buffer = buffer.slice(newlineIndex + 1)
        processLine(line)
        newlineIndex = buffer.indexOf('\n')
      }
    }

    buffer += decoder.decode()
    if (buffer.length > 0) {
      const remaining = buffer.split('\n')
      for (const line of remaining) {
        processLine(line)
      }
    }
    dispatch()
  } finally {
    try {
      await reader.cancel()
    } catch {
      // Ignore cancel errors if stream is already closed
    }
    reader.releaseLock()
  }
}
