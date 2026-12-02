local ChangeHistoryService = game:GetService("ChangeHistoryService")
local HttpService = game:GetService("HttpService")
local RunService = game:GetService("RunService")
local ScriptEditorService = game:GetService("ScriptEditorService")

local Config = require(script.Parent.Config)

local SyncManager = {}
SyncManager.__index = SyncManager

export type SyncEvent = {
  type: string,
  path: string,
  className: string?,
  source: string?
}

local function yieldFrame()
  local ok = pcall(function()
    RunService.Heartbeat:Wait()
  end)
  if not ok then
    task.wait()
  end
end

local function beginUndoRecording(name: string, displayName: string): string?
  local ok, id = pcall(function()
    if (ChangeHistoryService :: any).TryBeginRecording then
      return ChangeHistoryService:TryBeginRecording(name, displayName)
    end
    return nil
  end)
  if ok and type(id) == "string" then
    return id
  end
  return nil
end

local function finishUndoRecording(recordingId: string?, commit: boolean)
  if recordingId then
    pcall(function()
      local op = if commit then Enum.FinishRecordingOperation.Commit else Enum.FinishRecordingOperation.Cancel
      ChangeHistoryService:FinishRecording(recordingId, op)
    end)
  elseif commit then
    pcall(function()
      ChangeHistoryService:SetWaypoint("StudioBridge Sync")
    end)
  end
end

local function countMapEntries(tbl: { [any]: any }): number
  local count = 0
  for _ in pairs(tbl) do
    count += 1
  end
  return count
end

function SyncManager.new()
  local self = setmetatable({}, SyncManager)
  self.connected = false
  self.state = "disconnected" -- "disconnected" | "connected" | "retrying" | "syncing"
  self.manualDisconnect = true
  self.clientId = HttpService:GenerateGUID(false)
  self.serverUrl = Config.SERVER_URL
  self.connectedPort = nil :: number?
  self.projectName = nil :: string?
  self.sessionToken = nil :: string?
  self.lastPollEtag = nil :: string?

  self.isApplyingRemote = {} -- [Instance] = expiration_timestamp
  self.lastSyncedSource = {} -- [path] = string
  self.instancePaths = {} -- [Instance] = path
  self.trackedConnections = {} -- [Instance] = { RBXScriptConnection }

  self.pendingChanges = {} -- [path] = SyncEvent
  self.debounceTimer = nil :: thread?
  self.isFlushing = false

  self.retryAttempt = 0
  self.retryThread = nil :: thread?

  self.onStateChanged = nil :: ((state: string, detail: string?) -> ())?
  self.onNotification = nil :: ((kind: string, title: string, detail: string?) -> ())?
  self.onQueueChanged = nil :: ((count: number) -> ())?

  return self
end

function SyncManager:setState(state: string, detail: string?)
  self.state = state
  self.connected = (state == "connected" or state == "syncing")
  if self.onStateChanged then
    task.spawn(self.onStateChanged, state, detail)
  end
end

function SyncManager:notify(kind: string, title: string, detail: string?)
  if self.onNotification then
    task.spawn(self.onNotification, kind, title, detail)
  end
end

function SyncManager:emitQueueCount()
  if self.onQueueChanged then
    task.spawn(self.onQueueChanged, countMapEntries(self.pendingChanges))
  end
end

function SyncManager:buildHeaders(extra: { [string]: string }?): { [string]: string }
  local headers: { [string]: string } = {
    ["X-StudioBridge-Client-Id"] = self.clientId
  }
  if self.sessionToken and self.sessionToken ~= "" then
    headers["X-StudioBridge-Token"] = self.sessionToken
    headers["Authorization"] = "Bearer " .. self.sessionToken
  end
  if extra then
    for k, v in pairs(extra) do
      headers[k] = v
    end
  end
  return headers
end

function SyncManager:getScriptPath(instance: Instance): string?
  if not instance or not instance.Parent then return nil end

  local parts = {}
  local current: Instance? = instance

  while current and current ~= game do
    table.insert(parts, 1, current.Name)
    current = current.Parent
  end

  local rootService = parts[1]
  local isTarget = false
  for _, target in ipairs(Config.TARGET_SERVICES) do
    if rootService == target then
      isTarget = true
      break
    end
  end

  if not isTarget then return nil end

  return table.concat(parts, "/") .. ".luau"
end

local function findOrCreateInstance(pathStr: string, className: string): (Instance?, Instance?)
  local cleanPath = string.gsub(pathStr, "%.luau$", "")
  local parts = string.split(cleanPath, "/")

  local serviceName = parts[1]
  local current: Instance? = game:FindService(serviceName)
  if not current then return nil, nil end

  for i = 2, #parts - 1 do
    local partName = parts[i]
    local child = current:FindFirstChild(partName)
    if not child then
      child = Instance.new("Folder")
      child.Name = partName
      child.Parent = current
    end
    current = child
  end

  local targetName = parts[#parts]
  local existing = current:FindFirstChild(targetName)

  if existing then
    return existing, current
  end

  local newInst: Instance
  if className == "LocalScript" then
    newInst = Instance.new("LocalScript")
  elseif className == "ModuleScript" then
    newInst = Instance.new("ModuleScript")
  else
    newInst = Instance.new("Script")
  end

  newInst.Name = targetName
  newInst.Parent = current
  return newInst, current
end

function SyncManager:applyUpsert(event: SyncEvent)
  local source = event.source or ""
  local recordingId = beginUndoRecording("StudioBridgeUpsert", "StudioBridge: Sync " .. event.path)

  local instance = findOrCreateInstance(event.path, event.className or "Script")
  if not instance or not instance:IsA("LuaSourceContainer") then
    finishUndoRecording(recordingId, false)
    return
  end

  local openDoc = ScriptEditorService:FindScriptDocument(instance)
  if openDoc then
    local okGet, currentText = pcall(function()
      return openDoc:GetText()
    end)
    if okGet and currentText == source then
      self.lastSyncedSource[event.path] = source
      self.instancePaths[instance] = event.path
      finishUndoRecording(recordingId, false)
      return
    end
  else
    if (instance :: any).Source == source then
      self.lastSyncedSource[event.path] = source
      self.instancePaths[instance] = event.path
      finishUndoRecording(recordingId, false)
      return
    end
  end

  self.lastSyncedSource[event.path] = source
  self.isApplyingRemote[instance] = os.clock() + 2.0
  self.instancePaths[instance] = event.path

  task.spawn(function()
    local ok = pcall(function()
      ScriptEditorService:UpdateSourceAsync(instance, function(_oldSource)
        return source
      end)
    end)

    -- Refresh echo suppression after UpdateSourceAsync completes (important in Team Create)
    self.isApplyingRemote[instance] = os.clock() + 1.5
    finishUndoRecording(recordingId, ok)

    if not ok then
      self:notify("warn", "Script Update Failed", "Could not update " .. event.path)
    end
  end)
end

function SyncManager:applyDelete(event: SyncEvent)
  local cleanPath = string.gsub(event.path, "%.luau$", "")
  local parts = string.split(cleanPath, "/")

  local current: Instance? = game:FindService(parts[1])
  if not current then return end

  for i = 2, #parts do
    current = current:FindFirstChild(parts[i])
    if not current then return end
  end

  if current and current:IsA("LuaSourceContainer") then
    local recordingId = beginUndoRecording("StudioBridgeDelete", "StudioBridge: Delete " .. current.Name)
    self.isApplyingRemote[current] = os.clock() + 2.0
    self.instancePaths[current] = nil
    self.lastSyncedSource[event.path] = nil

    local conns = self.trackedConnections[current]
    if conns then
      for _, c in ipairs(conns) do
        c:Disconnect()
      end
      self.trackedConnections[current] = nil
    end

    -- Detach via Parent = nil instead of Destroy() so ChangeHistoryService Undo (Ctrl+Z) can restore it
    current.Parent = nil
    finishUndoRecording(recordingId, true)
  end
end

-- Queue and Debounce Studio -> Local push (retains unsent changes while disconnected/retrying)
function SyncManager:queueChange(event: SyncEvent)
  if self.manualDisconnect and self.state == "disconnected" then
    return
  end

  -- Echo suppression: check if source is identical to what we last received/sent
  if event.type == "upsert" and event.source then
    if self.lastSyncedSource[event.path] == event.source then
      return
    end
  end

  self.pendingChanges[event.path] = event
  self:emitQueueCount()

  -- If currently retrying/disconnected (non-manual), keep queued until reconnected
  if not self.connected then
    return
  end

  if self.debounceTimer then
    task.cancel(self.debounceTimer)
  end

  self.debounceTimer = task.delay(Config.INPUT_DEBOUNCE or 0.4, function()
    self:flushChanges()
  end)
end

function SyncManager:flushChanges()
  if not self.connected or self.isFlushing then
    return
  end

  local batchMap: { [string]: SyncEvent } = {}
  local events: { SyncEvent } = {}
  for pathKey, ev in pairs(self.pendingChanges) do
    batchMap[pathKey] = ev
    table.insert(events, ev)
  end
  self.pendingChanges = {}
  self.debounceTimer = nil
  self:emitQueueCount()

  if #events == 0 then return end

  self.isFlushing = true
  task.spawn(function()
    local success, response = pcall(function()
      return HttpService:RequestAsync({
        Url = self.serverUrl .. "/push",
        Method = "POST",
        Headers = self:buildHeaders({ ["Content-Type"] = "application/json" }),
        Body = HttpService:JSONEncode({ events = events })
      })
    end)

    self.isFlushing = false

    if not success or not response or not response.Success then
      -- Re-queue unsent events that weren't superseded by newer edits
      for pathKey, ev in pairs(batchMap) do
        if self.pendingChanges[pathKey] == nil then
          self.pendingChanges[pathKey] = ev
        end
      end
      self:emitQueueCount()

      local reason = if response then ("HTTP " .. tostring(response.StatusCode)) else "Network Error"
      warn("[StudioBridge] Failed to push changes:", reason)
      self:handleNetworkFailure("Push failed (" .. reason .. ")")
      return
    end

    -- Commit lastSyncedSource for sent events
    for _, ev in ipairs(events) do
      if ev.type == "upsert" and ev.source then
        self.lastSyncedSource[ev.path] = ev.source
      elseif ev.type == "delete" then
        self.lastSyncedSource[ev.path] = nil
      end
    end

    -- Inspect push results for merge conflicts
    local okDecode, body = pcall(function()
      return HttpService:JSONDecode(response.Body)
    end)
    if okDecode and type(body) == "table" and type(body.results) == "table" then
      for _, res in ipairs(body.results) do
        if res.status == "conflict" then
          local backup = res.conflictFile or "backup file"
          self:notify("conflict", "Conflict: " .. tostring(res.path), "Local changes saved to " .. tostring(backup))
        end
      end
    end

    -- If more changes accumulated while flushing, schedule another flush
    if next(self.pendingChanges) ~= nil and self.connected then
      self:flushChanges()
    end
  end)
end

function SyncManager:handleSourceChanged(instance: Instance, newSource: string)
  if self.manualDisconnect and self.state == "disconnected" then return end
  if not instance:IsA("LuaSourceContainer") then return end

  local ignoreUntil = self.isApplyingRemote[instance]
  if ignoreUntil and os.clock() < ignoreUntil then
    return
  end

  local pathStr = self:getScriptPath(instance)
  if not pathStr then return end

  self.instancePaths[instance] = pathStr

  self:queueChange({
    type = "upsert",
    path = pathStr,
    className = instance.ClassName,
    source = newSource
  })
end

function SyncManager:handleInstanceRemoved(instance: Instance)
  if self.manualDisconnect and self.state == "disconnected" then return end

  local pathStr = self.instancePaths[instance] or self:getScriptPath(instance)
  if not pathStr then return end

  self.instancePaths[instance] = nil

  local conns = self.trackedConnections[instance]
  if conns then
    for _, c in ipairs(conns) do
      c:Disconnect()
    end
    self.trackedConnections[instance] = nil
  end

  self:queueChange({
    type = "delete",
    path = pathStr
  })
end

function SyncManager:trackScript(instance: Instance)
  if not instance:IsA("LuaSourceContainer") then return end

  local pathStr = self:getScriptPath(instance)
  if not pathStr then return end

  self.instancePaths[instance] = pathStr

  if self.trackedConnections[instance] then
    for _, c in ipairs(self.trackedConnections[instance]) do
      c:Disconnect()
    end
  end

  local conns = {}

  table.insert(conns, instance:GetPropertyChangedSignal("Name"):Connect(function()
    local oldPath = self.instancePaths[instance]
    local newPath = self:getScriptPath(instance)

    if oldPath and newPath and oldPath ~= newPath then
      self.instancePaths[instance] = newPath
      self:queueChange({ type = "delete", path = oldPath })
      self:queueChange({
        type = "upsert",
        path = newPath,
        className = instance.ClassName,
        source = (instance :: any).Source
      })
    end
  end))

  table.insert(conns, instance:GetPropertyChangedSignal("Source"):Connect(function()
    self:handleSourceChanged(instance, (instance :: any).Source)
  end))

  self.trackedConnections[instance] = conns
end

export type ServerInfo = {
  url: string,
  port: number,
  projectName: string,
  projectRoot: string,
  token: string?,
  connectedClients: number
}

function SyncManager:probeHealth(url: string): (boolean, string?, ServerInfo?)
  local success, response = pcall(function()
    return HttpService:RequestAsync({
      Url = url .. "/health",
      Method = "GET"
    })
  end)

  if not success or not response or not response.Success then
    return false, nil, nil
  end

  local token: string? = nil
  local info: ServerInfo? = nil
  local okDecode, data = pcall(function()
    return HttpService:JSONDecode(response.Body)
  end)
  if okDecode and type(data) == "table" then
    token = data.token or data.sessionToken
    local portNum = tonumber(data.port) or tonumber(string.match(url, ":(%d+)$")) or 34872
    info = {
      url = url,
      port = portNum,
      projectName = if type(data.projectName) == "string" and data.projectName ~= "" then data.projectName else ("Port " .. tostring(portNum)),
      projectRoot = if type(data.projectRoot) == "string" then data.projectRoot else "",
      token = token,
      connectedClients = tonumber(data.connectedClients) or 0
    }
  end

  return true, token, info
end

function SyncManager:scanServers(): { ServerInfo }
  local servers: { ServerInfo } = {}
  local host = Config.HOST or "127.0.0.1"
  local startPort = Config.PORT_RANGE_START or 34872
  local endPort = Config.PORT_RANGE_END or 34882

  for port = startPort, endPort do
    local candidate = string.format("http://%s:%d", host, port)
    local ok, _, info = self:probeHealth(candidate)
    if ok and info then
      table.insert(servers, info)
    end
  end

  return servers
end

function SyncManager:connect(targetPort: number?): (boolean, { ServerInfo }?)
  self.manualDisconnect = false
  if self.retryThread then
    task.cancel(self.retryThread)
    self.retryThread = nil
  end

  local host = Config.HOST or "127.0.0.1"
  local ok = false
  local token: string? = nil
  local selectedInfo: ServerInfo? = nil

  if targetPort then
    local candidate = string.format("http://%s:%d", host, targetPort)
    ok, token, selectedInfo = self:probeHealth(candidate)
    if ok then
      self.serverUrl = candidate
    end
  else
    local servers = self:scanServers()
    if #servers == 1 then
      selectedInfo = servers[1]
      self.serverUrl = selectedInfo.url
      token = selectedInfo.token
      ok = true
    elseif #servers > 1 then
      self:setState("disconnected", string.format("%d servers running - select port", #servers))
      self:notify("warn", "Multiple Servers Found", "Select a target port/project from Scan list")
      return false, servers
    end
  end

  if ok then
    self.sessionToken = token
    self.connectedPort = if selectedInfo then selectedInfo.port else targetPort
    self.projectName = if selectedInfo then selectedInfo.projectName else nil
    self.lastPollEtag = nil
    self.retryAttempt = 0
    local label = if self.projectName and self.connectedPort
      then string.format(":%d (%s)", self.connectedPort, self.projectName)
      else self.serverUrl
    self:setState("connected", label)
    if next(self.pendingChanges) ~= nil then
      self:flushChanges()
    end
    return true, nil
  end

  return false, nil
end

function SyncManager:disconnect()
  self.manualDisconnect = true
  self.sessionToken = nil
  self.lastPollEtag = nil
  if self.retryThread then
    task.cancel(self.retryThread)
    self.retryThread = nil
  end
  if self.debounceTimer then
    task.cancel(self.debounceTimer)
    self.debounceTimer = nil
  end
  self.retryAttempt = 0
  self:setState("disconnected")
end

function SyncManager:handleNetworkFailure(reason: string)
  if self.manualDisconnect then return end
  if self.retryThread then return end -- Already retrying

  self.retryAttempt += 1
  local base = Config.RETRY_BASE_DELAY or 1.0
  local maxDelay = Config.RETRY_MAX_DELAY or 30.0
  local delaySec = math.min(maxDelay, base * (2 ^ (self.retryAttempt - 1)))
  -- Add small jitter (0..0.3s)
  delaySec = delaySec + math.random() * 0.3

  local detail = string.format("Retry #%d in %.1fs (%s)", self.retryAttempt, delaySec, reason)
  self:setState("retrying", detail)
  self:notify("warn", "Connection Lost", detail)

  self.retryThread = task.delay(delaySec, function()
    self.retryThread = nil
    if self.manualDisconnect then return end

    local ok = self:connect(self.connectedPort)
    if ok then
      self:notify("info", "Reconnected", "Restored connection to " .. self.serverUrl)
    else
      self:handleNetworkFailure("Server unreachable")
    end
  end)
end

function SyncManager:applyEventsTimeSliced(events: { SyncEvent }, onPollEvents: (({ SyncEvent }) -> ())?)
  local budget = Config.FRAME_BUDGET_SECONDS or 0.004
  local sliceStart = os.clock()

  local co = coroutine.create(function()
    for _, ev in ipairs(events) do
      if os.clock() - sliceStart >= budget then
        coroutine.yield()
        sliceStart = os.clock()
      end

      if ev.type == "upsert" then
        self:applyUpsert(ev)
      elseif ev.type == "delete" then
        self:applyDelete(ev)
      end
    end
  end)

  local ok, err = coroutine.resume(co)
  while ok and coroutine.status(co) ~= "dead" do
    yieldFrame()
    ok, err = coroutine.resume(co)
  end

  if not ok then
    warn("[StudioBridge] Time-sliced apply error:", err)
  end

  if onPollEvents then
    onPollEvents(events)
  end
end

function SyncManager:poll(onPollEvents: (({ SyncEvent }) -> ())?)
  if not self.connected then return end

  local extraHeaders: { [string]: string }? = nil
  if self.lastPollEtag then
    extraHeaders = { ["If-None-Match"] = self.lastPollEtag }
  end

  local success, response = pcall(function()
    return HttpService:RequestAsync({
      Url = self.serverUrl .. "/poll",
      Method = "GET",
      Headers = self:buildHeaders(extraHeaders)
    })
  end)

  if not success or not response then
    self:handleNetworkFailure("Poll network error")
    return
  end

  if response.StatusCode == 304 then
    return
  end

  if not response.Success then
    self:handleNetworkFailure("HTTP " .. tostring(response.StatusCode))
    return
  end

  if response.Headers then
    local etag = response.Headers["etag"] or response.Headers["ETag"]
    if etag and etag ~= "" then
      self.lastPollEtag = etag
    end
  end

  local okDecode, data = pcall(function()
    return HttpService:JSONDecode(response.Body)
  end)
  if not okDecode or type(data) ~= "table" then
    return
  end

  if type(data.etag) == "string" and data.etag ~= "" then
    self.lastPollEtag = data.etag
  end

  if data.events and #data.events > 0 then
    self:applyEventsTimeSliced(data.events, onPollEvents)
  end
end

function SyncManager:exportAll(): boolean
  local prevState = self.state
  self:setState("syncing", "Exporting scripts...")

  local scripts = {}
  local budget = Config.FRAME_BUDGET_SECONDS or 0.004
  local sliceStart = os.clock()

  local co = coroutine.create(function()
    for _, serviceName in ipairs(Config.TARGET_SERVICES) do
      local service = game:FindService(serviceName)
      if service then
        local stack: { Instance } = { service }
        while #stack > 0 do
          if os.clock() - sliceStart >= budget then
            coroutine.yield()
            sliceStart = os.clock()
          end

          local current = table.remove(stack) :: Instance
          if current == service or current.Parent ~= nil then
            if current:IsA("LuaSourceContainer") then
              local p = self:getScriptPath(current)
              if p then
                local src = (current :: any).Source
                self.lastSyncedSource[p] = src
                self.instancePaths[current] = p
                table.insert(scripts, {
                  path = p,
                  className = current.ClassName,
                  source = src
                })
              end
            end

            local children = current:GetChildren()
            for i = #children, 1, -1 do
              table.insert(stack, children[i])
            end
          end
        end
      end
    end
  end)

  local okCo, errCo = coroutine.resume(co)
  while okCo and coroutine.status(co) ~= "dead" do
    yieldFrame()
    okCo, errCo = coroutine.resume(co)
  end

  if not okCo then
    warn("[StudioBridge] exportAll traversal error:", errCo)
    self:setState(prevState)
    return false
  end

  local success, response = pcall(function()
    return HttpService:RequestAsync({
      Url = self.serverUrl .. "/export",
      Method = "POST",
      Headers = self:buildHeaders({ ["Content-Type"] = "application/json" }),
      Body = HttpService:JSONEncode({ scripts = scripts })
    })
  end)

  if success and response and response.Success then
    self:setState("connected")
    self:notify("info", "Export Complete", string.format("Exported %d scripts", #scripts))
    return true
  else
    self:handleNetworkFailure("Export failed")
    return false
  end
end

return SyncManager
