local HttpService = game:GetService("HttpService")
local LogService = game:GetService("LogService")
local RunService = game:GetService("RunService")
local ScriptEditorService = game:GetService("ScriptEditorService")

local Config = require(script.Parent.Config)
local TreeExporter = require(script.Parent.TreeExporter)
local SyncManager = require(script.Parent.SyncManager)

local sync = SyncManager.new()

-- UI Setup
local toolbar = plugin:CreateToolbar("StudioBridge")
local toggleButton = toolbar:CreateButton(
  "StudioBridge",
  "Toggle StudioBridge bi-directional sync",
  "rbxassetid://4458901886"
)

local widgetInfo = DockWidgetPluginGuiInfo.new(
  Enum.InitialDockState.Right,
  false,
  false,
  280,
  340,
  240,
  220
)
local widget = plugin:CreateDockWidgetPluginGui("StudioBridgeGui", widgetInfo)
widget.Title = "StudioBridge Sync"

local frame = Instance.new("Frame")
frame.Size = UDim2.new(1, 0, 1, 0)
frame.BackgroundColor3 = Color3.fromRGB(35, 35, 35)
frame.BorderSizePixel = 0
frame.Parent = widget

local statusLabel = Instance.new("TextLabel")
statusLabel.Size = UDim2.new(1, -20, 0, 24)
statusLabel.Position = UDim2.new(0, 10, 0, 8)
statusLabel.Text = "Status: Disconnected"
statusLabel.TextColor3 = Color3.fromRGB(255, 100, 100)
statusLabel.BackgroundTransparency = 1
statusLabel.Font = Enum.Font.SourceSansBold
statusLabel.TextSize = 16
statusLabel.TextXAlignment = Enum.TextXAlignment.Left
statusLabel.Parent = frame

local detailLabel = Instance.new("TextLabel")
detailLabel.Size = UDim2.new(1, -20, 0, 18)
detailLabel.Position = UDim2.new(0, 10, 0, 32)
detailLabel.Text = "Queued: 0"
detailLabel.TextColor3 = Color3.fromRGB(180, 180, 180)
detailLabel.BackgroundTransparency = 1
detailLabel.Font = Enum.Font.SourceSans
detailLabel.TextSize = 13
detailLabel.TextXAlignment = Enum.TextXAlignment.Left
detailLabel.TextTruncate = Enum.TextTruncate.AtEnd
detailLabel.Parent = frame

local portLabel = Instance.new("TextLabel")
portLabel.Size = UDim2.new(0, 36, 0, 26)
portLabel.Position = UDim2.new(0, 10, 0, 54)
portLabel.Text = "Port:"
portLabel.TextColor3 = Color3.fromRGB(200, 200, 200)
portLabel.BackgroundTransparency = 1
portLabel.Font = Enum.Font.SourceSansBold
portLabel.TextSize = 13
portLabel.TextXAlignment = Enum.TextXAlignment.Left
portLabel.Parent = frame

local portBox = Instance.new("TextBox")
portBox.Size = UDim2.new(1, -114, 0, 26)
portBox.Position = UDim2.new(0, 48, 0, 54)
portBox.PlaceholderText = "Auto (34872-34882)"
portBox.Text = ""
portBox.ClearTextOnFocus = false
portBox.BackgroundColor3 = Color3.fromRGB(26, 26, 26)
portBox.TextColor3 = Color3.fromRGB(235, 235, 235)
portBox.PlaceholderColor3 = Color3.fromRGB(130, 130, 130)
portBox.Font = Enum.Font.SourceSans
portBox.TextSize = 13
portBox.BorderSizePixel = 0
portBox.Parent = frame

local scanButton = Instance.new("TextButton")
scanButton.Size = UDim2.new(0, 52, 0, 26)
scanButton.Position = UDim2.new(1, -62, 0, 54)
scanButton.Text = "Scan"
scanButton.BackgroundColor3 = Color3.fromRGB(70, 75, 85)
scanButton.TextColor3 = Color3.fromRGB(240, 240, 240)
scanButton.Font = Enum.Font.SourceSansBold
scanButton.TextSize = 13
scanButton.BorderSizePixel = 0
scanButton.Parent = frame

local connectButton = Instance.new("TextButton")
connectButton.Size = UDim2.new(1, -20, 0, 30)
connectButton.Position = UDim2.new(0, 10, 0, 86)
connectButton.Text = "Connect"
connectButton.BackgroundColor3 = Color3.fromRGB(50, 120, 200)
connectButton.TextColor3 = Color3.fromRGB(255, 255, 255)
connectButton.Font = Enum.Font.SourceSansBold
connectButton.TextSize = 14
connectButton.BorderSizePixel = 0
connectButton.Parent = frame

local pullButton = Instance.new("TextButton")
pullButton.Size = UDim2.new(1, -20, 0, 30)
pullButton.Position = UDim2.new(0, 10, 0, 122)
pullButton.Text = "Pull from Studio (Export to Local)"
pullButton.BackgroundColor3 = Color3.fromRGB(60, 60, 60)
pullButton.TextColor3 = Color3.fromRGB(220, 220, 220)
pullButton.Font = Enum.Font.SourceSans
pullButton.TextSize = 14
pullButton.BorderSizePixel = 0
pullButton.Parent = frame

local notifHeader = Instance.new("TextLabel")
notifHeader.Size = UDim2.new(1, -80, 0, 20)
notifHeader.Position = UDim2.new(0, 10, 0, 158)
notifHeader.Text = "Servers & Notifications"
notifHeader.TextColor3 = Color3.fromRGB(200, 200, 200)
notifHeader.BackgroundTransparency = 1
notifHeader.Font = Enum.Font.SourceSansBold
notifHeader.TextSize = 13
notifHeader.TextXAlignment = Enum.TextXAlignment.Left
notifHeader.Parent = frame

local clearButton = Instance.new("TextButton")
clearButton.Size = UDim2.new(0, 55, 0, 20)
clearButton.Position = UDim2.new(1, -65, 0, 158)
clearButton.Text = "Clear"
clearButton.BackgroundColor3 = Color3.fromRGB(55, 55, 55)
clearButton.TextColor3 = Color3.fromRGB(200, 200, 200)
clearButton.Font = Enum.Font.SourceSans
clearButton.TextSize = 12
clearButton.BorderSizePixel = 0
clearButton.Parent = frame

local notifList = Instance.new("ScrollingFrame")
notifList.Size = UDim2.new(1, -20, 1, -190)
notifList.Position = UDim2.new(0, 10, 0, 182)
notifList.BackgroundColor3 = Color3.fromRGB(26, 26, 26)
notifList.BorderSizePixel = 0
notifList.ScrollBarThickness = 6
notifList.AutomaticCanvasSize = Enum.AutomaticSize.Y
notifList.CanvasSize = UDim2.new(0, 0, 0, 0)
notifList.Parent = frame

local notifLayout = Instance.new("UIListLayout")
notifLayout.SortOrder = Enum.SortOrder.LayoutOrder
notifLayout.Padding = UDim.new(0, 4)
notifLayout.Parent = notifList

local notifOrder = 0
local MAX_NOTIFICATIONS = 30

local function addNotification(kind: string, title: string, detail: string?)
  notifOrder += 1
  local card = Instance.new("Frame")
  card.Size = UDim2.new(1, -6, 0, if detail and detail ~= "" then 38 else 22)
  card.LayoutOrder = -notifOrder -- Newest at top
  card.BorderSizePixel = 0

  if kind == "conflict" then
    card.BackgroundColor3 = Color3.fromRGB(95, 45, 30)
  elseif kind == "error" then
    card.BackgroundColor3 = Color3.fromRGB(85, 35, 35)
  elseif kind == "warn" then
    card.BackgroundColor3 = Color3.fromRGB(75, 60, 25)
  else
    card.BackgroundColor3 = Color3.fromRGB(40, 48, 56)
  end

  local titleLbl = Instance.new("TextLabel")
  titleLbl.Size = UDim2.new(1, -8, 0, 18)
  titleLbl.Position = UDim2.new(0, 4, 0, 2)
  titleLbl.BackgroundTransparency = 1
  titleLbl.Font = Enum.Font.SourceSansBold
  titleLbl.TextSize = 12
  titleLbl.TextXAlignment = Enum.TextXAlignment.Left
  titleLbl.TextTruncate = Enum.TextTruncate.AtEnd
  titleLbl.Text = string.format("[%s] %s", os.date("%H:%M:%S"), title)
  titleLbl.TextColor3 = if kind == "conflict"
    then Color3.fromRGB(255, 190, 120)
    elseif kind == "warn" then Color3.fromRGB(255, 220, 120)
    elseif kind == "error" then Color3.fromRGB(255, 140, 140)
    else Color3.fromRGB(220, 235, 255)
  titleLbl.Parent = card

  if detail and detail ~= "" then
    local detailLbl = Instance.new("TextLabel")
    detailLbl.Size = UDim2.new(1, -8, 0, 16)
    detailLbl.Position = UDim2.new(0, 4, 0, 19)
    detailLbl.BackgroundTransparency = 1
    detailLbl.Font = Enum.Font.SourceSans
    detailLbl.TextSize = 11
    detailLbl.TextXAlignment = Enum.TextXAlignment.Left
    detailLbl.TextTruncate = Enum.TextTruncate.AtEnd
    detailLbl.Text = detail
    detailLbl.TextColor3 = Color3.fromRGB(205, 205, 205)
    detailLbl.Parent = card
  end

  card.Parent = notifList

  -- Trim old notifications
  local children = notifList:GetChildren()
  local frames = {}
  for _, ch in ipairs(children) do
    if ch:IsA("Frame") then
      table.insert(frames, ch)
    end
  end
  if #frames > MAX_NOTIFICATIONS then
    table.sort(frames, function(a, b)
      return a.LayoutOrder < b.LayoutOrder
    end)
    for i = MAX_NOTIFICATIONS + 1, #frames do
      frames[i]:Destroy()
    end
  end
end

clearButton.MouseButton1Click:Connect(function()
  for _, ch in ipairs(notifList:GetChildren()) do
    if ch:IsA("Frame") or ch:IsA("TextButton") then
      ch:Destroy()
    end
  end
end)

toggleButton.Click:Connect(function()
  widget.Enabled = not widget.Enabled
end)

local currentQueueCount = 0
local currentDetailText = ""

local function refreshDetailLabel()
  if currentDetailText ~= "" then
    detailLabel.Text = string.format("Queued: %d | %s", currentQueueCount, currentDetailText)
  else
    detailLabel.Text = string.format("Queued: %d", currentQueueCount)
  end
end

sync.onStateChanged = function(state: string, detail: string?)
  currentDetailText = detail or ""
  if state == "connected" then
    statusLabel.Text = "Status: Connected"
    statusLabel.TextColor3 = Color3.fromRGB(100, 255, 100)
    connectButton.Text = "Disconnect"
    connectButton.BackgroundColor3 = Color3.fromRGB(200, 60, 60)
  elseif state == "syncing" then
    statusLabel.Text = "Status: Syncing..."
    statusLabel.TextColor3 = Color3.fromRGB(100, 200, 255)
    connectButton.Text = "Disconnect"
    connectButton.BackgroundColor3 = Color3.fromRGB(200, 60, 60)
  elseif state == "retrying" then
    statusLabel.Text = "Status: Reconnecting..."
    statusLabel.TextColor3 = Color3.fromRGB(255, 190, 80)
    connectButton.Text = "Cancel Retry"
    connectButton.BackgroundColor3 = Color3.fromRGB(180, 110, 40)
  else
    statusLabel.Text = "Status: Disconnected"
    statusLabel.TextColor3 = Color3.fromRGB(255, 100, 100)
    connectButton.Text = "Connect"
    connectButton.BackgroundColor3 = Color3.fromRGB(50, 120, 200)
  end
  refreshDetailLabel()
end

sync.onQueueChanged = function(count: number)
  currentQueueCount = count
  refreshDetailLabel()
end

sync.onNotification = function(kind: string, title: string, detail: string?)
  addNotification(kind, title, detail)
end

-- Initialize listeners for all target services (time-sliced initial scan)
local function setupServiceListeners()
  local budget = Config.FRAME_BUDGET_SECONDS or 0.004

  for _, serviceName in ipairs(Config.TARGET_SERVICES) do
    local service = game:FindService(serviceName)
    if service then
      -- Time-slice initial script tracking so large places never freeze on startup
      task.spawn(function()
        local sliceStart = os.clock()
        local stack: { Instance } = { service }
        while #stack > 0 do
          if os.clock() - sliceStart >= budget then
            pcall(function()
              RunService.Heartbeat:Wait()
            end)
            sliceStart = os.clock()
          end
          local current = table.remove(stack) :: Instance
          if current == service or current.Parent ~= nil then
            if current:IsA("LuaSourceContainer") then
              sync:trackScript(current)
            end
            for _, child in ipairs(current:GetChildren()) do
              table.insert(stack, child)
            end
          end
        end
      end)

      service.DescendantAdded:Connect(function(desc)
        if desc:IsA("LuaSourceContainer") then
          sync:trackScript(desc)
          if sync.connected or sync.state == "retrying" then
            task.delay(0.1, function()
              if desc.Parent and not sync.manualDisconnect then
                sync:handleSourceChanged(desc, (desc :: any).Source)
              end
            end)
          end
        elseif desc:IsA("Folder") then
          desc:GetPropertyChangedSignal("Name"):Connect(function()
            for _, child in ipairs(desc:GetDescendants()) do
              if child:IsA("LuaSourceContainer") then
                sync:trackScript(child)
                if not sync.manualDisconnect then
                  sync:handleSourceChanged(child, (child :: any).Source)
                end
              end
            end
          end)
        end
      end)

      service.DescendantRemoving:Connect(function(desc)
        if desc:IsA("LuaSourceContainer") then
          sync:handleInstanceRemoved(desc)
        end
      end)
    end
  end
end

setupServiceListeners()

-- 1. ScriptEditorService.TextDocumentDidChange listener for real-time keystroke sync
ScriptEditorService.TextDocumentDidChange:Connect(function(document)
  if sync.manualDisconnect and sync.state == "disconnected" then return end

  local scriptInstance = document:GetScript()
  if not scriptInstance then return end

  local success, text = pcall(function()
    return document:GetText()
  end)

  if success and text then
    sync:handleSourceChanged(scriptInstance, text)
  end
end)

local function connectToServer(targetPort: number?)
  local ok, multipleServers = sync:connect(targetPort)
  if ok then
    if sync.connectedPort then
      portBox.Text = tostring(sync.connectedPort)
    end
    local label = if sync.projectName and sync.connectedPort
      then string.format(":%d (%s)", sync.connectedPort, sync.projectName)
      else sync.serverUrl
    print("[StudioBridge] Connected to Local Bridge Server at " .. label)
    addNotification("info", "Connected", label)

    -- Send initial tree (time-sliced)
    task.spawn(function()
      pcall(function()
        local tree = TreeExporter.generate()
        HttpService:RequestAsync({
          Url = sync.serverUrl .. "/tree",
          Method = "POST",
          Headers = sync:buildHeaders({ ["Content-Type"] = "application/json" }),
          Body = HttpService:JSONEncode({ tree = tree })
        })
      end)
    end)
  elseif multipleServers and #multipleServers > 1 then
    for _, srv in ipairs(multipleServers) do
      notifOrder += 1
      local btn = Instance.new("TextButton")
      btn.Size = UDim2.new(1, -6, 0, 34)
      btn.LayoutOrder = -notifOrder
      btn.BorderSizePixel = 0
      btn.BackgroundColor3 = Color3.fromRGB(45, 75, 115)
      btn.TextColor3 = Color3.fromRGB(240, 245, 255)
      btn.Font = Enum.Font.SourceSansBold
      btn.TextSize = 12
      btn.TextXAlignment = Enum.TextXAlignment.Left
      btn.TextTruncate = Enum.TextTruncate.AtEnd
      btn.Text = string.format("  Connect :%d - %s (%d clients)", srv.port, srv.projectName, srv.connectedClients)
      btn.Parent = notifList

      btn.MouseButton1Click:Connect(function()
        if sync.state ~= "disconnected" then
          sync:disconnect()
        end
        portBox.Text = tostring(srv.port)
        connectToServer(srv.port)
      end)
    end
    sync:disconnect()
  else
    local targetText = if targetPort then ("port " .. tostring(targetPort)) else "ports 34872-34882"
    warn("[StudioBridge] Could not connect to local server on " .. targetText)
    addNotification("error", "Connection Failed", "No server found on " .. targetText)
    sync:disconnect()
  end
end

scanButton.MouseButton1Click:Connect(function()
  task.spawn(function()
    local servers = sync:scanServers()
    if #servers == 0 then
      addNotification("warn", "Scan Complete", "No StudioBridge servers found (34872-34882)")
      return
    end
    for _, srv in ipairs(servers) do
      notifOrder += 1
      local btn = Instance.new("TextButton")
      btn.Size = UDim2.new(1, -6, 0, 34)
      btn.LayoutOrder = -notifOrder
      btn.BorderSizePixel = 0
      btn.BackgroundColor3 = Color3.fromRGB(45, 75, 115)
      btn.TextColor3 = Color3.fromRGB(240, 245, 255)
      btn.Font = Enum.Font.SourceSansBold
      btn.TextSize = 12
      btn.TextXAlignment = Enum.TextXAlignment.Left
      btn.TextTruncate = Enum.TextTruncate.AtEnd
      btn.Text = string.format("  Connect :%d - %s (%d clients)", srv.port, srv.projectName, srv.connectedClients)
      btn.Parent = notifList

      btn.MouseButton1Click:Connect(function()
        if sync.state ~= "disconnected" then
          sync:disconnect()
        end
        portBox.Text = tostring(srv.port)
        connectToServer(srv.port)
      end)
    end
  end)
end)

connectButton.MouseButton1Click:Connect(function()
  if sync.state == "disconnected" then
    local trimmedPort = string.gsub(portBox.Text or "", "%s+", "")
    local explicitPort = if trimmedPort ~= "" then tonumber(trimmedPort) else nil
    if trimmedPort ~= "" and (not explicitPort or explicitPort < 1 or explicitPort > 65535) then
      addNotification("error", "Invalid Port", "Enter a port number (1-65535) or leave blank for Auto")
      return
    end
    connectToServer(explicitPort)
  else
    sync:disconnect()
    print("[StudioBridge] Disconnected.")
    addNotification("info", "Disconnected", "Manual disconnect")
  end
end)

pullButton.MouseButton1Click:Connect(function()
  if not sync.connected then
    warn("[StudioBridge] Please connect first before pulling.")
    addNotification("warn", "Not Connected", "Connect before pulling from Studio")
    return
  end
  task.spawn(function()
    local ok = sync:exportAll()
    if ok then
      print("[StudioBridge] Successfully exported all scripts to local folder.")
    else
      warn("[StudioBridge] Export failed.")
    end
  end)
end)

-- Polling Loop
task.spawn(function()
  while true do
    if sync.connected then
      sync:poll(function(events)
        currentDetailText = string.format("Last sync: %s (%d)", os.date("%H:%M:%S"), #events)
        refreshDetailLabel()
      end)
    end
    task.wait(Config.POLL_INTERVAL)
  end
end)

-- Log Bridge
local logQueue = {}
LogService.MessageOut:Connect(function(message, messageType)
  if not sync.connected then return end

  local level = "INFO"
  if messageType == Enum.MessageType.MessageWarning then
    level = "WARN"
  elseif messageType == Enum.MessageType.MessageError then
    level = "ERROR"
  end

  local timestamp = os.date("%H:%M:%S")
  table.insert(logQueue, {
    timestamp = timestamp,
    level = level,
    message = message
  })
end)

-- Log Flush Loop (every 500ms)
task.spawn(function()
  while true do
    if sync.connected and #logQueue > 0 then
      local batch = logQueue
      logQueue = {}
      pcall(function()
        HttpService:RequestAsync({
          Url = sync.serverUrl .. "/logs",
          Method = "POST",
          Headers = sync:buildHeaders({ ["Content-Type"] = "application/json" }),
          Body = HttpService:JSONEncode({ logs = batch })
        })
      end)
    end
    task.wait(0.5)
  end
end)
