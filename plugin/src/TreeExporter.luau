local RunService = game:GetService("RunService")

local Config = require(script.Parent.Config)

local TreeExporter = {}

local SERVICES_TO_EXPORT = {
  "Workspace",
  "ReplicatedStorage",
  "ServerScriptService",
  "ServerStorage",
  "StarterPlayer"
}

local function yieldFrame()
  local ok = pcall(function()
    RunService.Heartbeat:Wait()
  end)
  if not ok then
    task.wait()
  end
end

local function formatAttributes(instance: Instance): string
  local attrs = instance:GetAttributes()
  local parts = {}
  for key, value in pairs(attrs) do
    table.insert(parts, string.format("%s=%s", tostring(key), tostring(value)))
  end
  if #parts > 0 then
    return " (Attributes: " .. table.concat(parts, ", ") .. ")"
  end
  return ""
end

local function traverseIterative(root: Instance, buffer: { string }, budget: number, sliceStart: number): number
  -- Explicit stack of { instance, indent } to avoid deep recursion and allow clean yielding
  local stack: { { instance: Instance, indent: number } } = {
    { instance = root, indent = 0 }
  }

  while #stack > 0 do
    if os.clock() - sliceStart >= budget then
      coroutine.yield()
      sliceStart = os.clock()
    end

    local node = table.remove(stack) :: { instance: Instance, indent: number }
    local instance = node.instance
    local indent = node.indent

    -- Guard against instances destroyed while yielding across frames
    if instance == root or instance.Parent ~= nil then
      local prefix = string.rep("  ", indent)
      local line = string.format("%s%s [%s]%s", prefix, instance.Name, instance.ClassName, formatAttributes(instance))
      table.insert(buffer, line)

      local children = instance:GetChildren()
      -- Push in reverse order so children are visited in original order
      for i = #children, 1, -1 do
        local child = children[i]
        if child.ClassName ~= "Terrain" then
          table.insert(stack, { instance = child, indent = indent + 1 })
        end
      end
    end
  end

  return sliceStart
end

function TreeExporter.generate(budgetSeconds: number?): string
  local budget = budgetSeconds or Config.FRAME_BUDGET_SECONDS or 0.004
  local buffer: { string } = {}
  local sliceStart = os.clock()

  -- Run traversal inside a coroutine so time-slicing works cleanly
  local co = coroutine.create(function()
    for _, serviceName in ipairs(SERVICES_TO_EXPORT) do
      local service = game:FindService(serviceName)
      if service then
        sliceStart = traverseIterative(service, buffer, budget, sliceStart)
      end
    end
  end)

  local ok, err = coroutine.resume(co)
  while ok and coroutine.status(co) ~= "dead" do
    yieldFrame()
    ok, err = coroutine.resume(co)
  end

  if not ok then
    warn("[StudioBridge] TreeExporter error:", err)
  end

  return table.concat(buffer, "\n")
end

return TreeExporter
