# Memory Extraction Route Tasks

1. Define request/response schema for /api/memory/extract
2. Implement route in routes/memory.ts invoking extraction directly on provided text
3. Reuse existing extractInlinePersonalMemories logic or factor minimal shared function
4. Save extracted memories and return them to client with status
5. Add logging events (memory_extract_request, memory_extract_result)
6. Provide OpenAPI-like contract in docs
