local Config = {
  SERVER_URL = "http://127.0.0.1:34872",
  HOST = "127.0.0.1",
  PORT_RANGE_START = 34872,
  PORT_RANGE_END = 34882,
  POLL_INTERVAL = 0.3, -- 300ms polling
  INPUT_DEBOUNCE = 0.4, -- 400ms typing debounce
  TREE_DEBOUNCE = 2.0, -- 2s tree export debounce
  FRAME_BUDGET_SECONDS = 0.004, -- 4ms per-frame time budget for time-sliced work
  RETRY_BASE_DELAY = 1.0, -- Initial exponential backoff delay (seconds)
  RETRY_MAX_DELAY = 30.0, -- Max exponential backoff delay (seconds)
  TARGET_SERVICES = {
    "ReplicatedStorage",
    "ServerScriptService",
    "StarterPlayer"
  }
}

return Config
