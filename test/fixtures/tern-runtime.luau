local function sortedKeys(t)
	local keys = {}
	for key in t do
		table.insert(keys, key)
	end
	table.sort(keys, function(a, b)
		return tostring(a) < tostring(b)
	end)
	return keys
end

local ESCAPES = { ['"'] = '\\"', ["\\"] = "\\\\", ["\n"] = "\\n", ["\r"] = "\\r", ["\t"] = "\\t" }

local function encodeString(s)
	local escaped = string.gsub(s, '[%c"\\]', function(c)
		return ESCAPES[c] or string.format("\\u%04x", string.byte(c))
	end)
	return '"' .. escaped .. '"'
end

local function encode(value)
	local kind = type(value)
	if value == nil then
		return "null"
	elseif kind == "boolean" then
		return tostring(value)
	elseif kind == "number" then
		if value == math.floor(value) and math.abs(value) < 2 ^ 53 then
			return string.format("%d", value)
		end
		return tostring(value)
	elseif kind == "string" then
		return encodeString(value)
	elseif kind == "table" then
		local count = 0
		for _ in value do
			count += 1
		end
		local parts = {}
		if count == #value then
			for _, item in ipairs(value) do
				table.insert(parts, encode(item))
			end
			return "[" .. table.concat(parts, ",") .. "]"
		end
		for _, key in sortedKeys(value) do
			table.insert(parts, encodeString(tostring(key)) .. ":" .. encode(value[key]))
		end
		return "{" .. table.concat(parts, ",") .. "}"
	end
	error("cannot encode a " .. kind)
end

local UNESCAPES = { ['"'] = '"', ["\\"] = "\\", ["/"] = "/", b = "\b", f = "\f", n = "\n", r = "\r", t = "\t" }

local function decode(text)
	local pos = 1
	local function skip()
		pos = string.find(text, "[^ \t\r\n]", pos) or #text + 1
	end
	local function at()
		return string.sub(text, pos, pos)
	end
	local function parseString()
		local parts = {}
		pos += 1
		while true do
			local c = at()
			if c == "" then
				error("unterminated JSON string")
			elseif c == '"' then
				pos += 1
				return table.concat(parts)
			elseif c == "\\" then
				local escape = string.sub(text, pos + 1, pos + 1)
				if escape == "u" then
					local code = tonumber(string.sub(text, pos + 2, pos + 5), 16)
					if code == nil then
						error("bad JSON escape")
					end
					table.insert(parts, utf8.char(code))
					pos += 6
				else
					local plain = UNESCAPES[escape]
					if plain == nil then
						error("bad JSON escape")
					end
					table.insert(parts, plain)
					pos += 2
				end
			else
				local stop = string.find(text, '["\\]', pos) or #text + 1
				table.insert(parts, string.sub(text, pos, stop - 1))
				pos = stop
			end
		end
	end
	local value
	value = function()
		skip()
		local c = at()
		if c == "{" then
			pos += 1
			local object = {}
			skip()
			if at() == "}" then
				pos += 1
				return object
			end
			while true do
				skip()
				if at() ~= '"' then
					error("JSON object key expected")
				end
				local key = parseString()
				skip()
				if at() ~= ":" then
					error("JSON colon expected")
				end
				pos += 1
				object[key] = value()
				skip()
				local separator = at()
				pos += 1
				if separator == "}" then
					return object
				elseif separator ~= "," then
					error("JSON comma expected")
				end
			end
		elseif c == "[" then
			pos += 1
			local array = {}
			skip()
			if at() == "]" then
				pos += 1
				return array
			end
			while true do
				array[#array + 1] = value()
				skip()
				local separator = at()
				pos += 1
				if separator == "]" then
					return array
				elseif separator ~= "," then
					error("JSON comma expected")
				end
			end
		elseif c == '"' then
			return parseString()
		elseif string.sub(text, pos, pos + 3) == "true" then
			pos += 4
			return true
		elseif string.sub(text, pos, pos + 4) == "false" then
			pos += 5
			return false
		elseif string.sub(text, pos, pos + 3) == "null" then
			pos += 4
			return nil
		end
		local number = string.match(text, "^-?%d+%.?%d*[eE]?[-+]?%d*", pos)
		if number == nil then
			error("JSON value expected at " .. pos)
		end
		pos += #number
		return tonumber(number)
	end
	local result = value()
	skip()
	if pos <= #text then
		error("trailing JSON text at " .. pos)
	end
	return result
end

local handlers = {}
local timers = {}
local blocks = {}
local panes = {}
local surfaces = {}
local agents = {}
local log = {}
local nextPane = 1000

local function capped(node, levels)
	if node == nil then
		return nil
	end
	local copy = { id = node.id, k = node.k, p = node.p }
	if node.c ~= nil then
		if levels <= 0 then
			local count = 0
			local function countAll(parent)
				for _, child in parent.c or {} do
					count += 1
					countAll(child)
				end
			end
			countAll(node)
			copy.more = count
		else
			local children = {}
			for _, child in node.c do
				table.insert(children, capped(child, levels - 1))
			end
			copy.c = children
		end
	end
	return copy
end

local function find(node, id)
	if node == nil then
		return nil
	elseif node.id == id then
		return node
	end
	for _, child in node.c or {} do
		local found = find(child, id)
		if found ~= nil then
			return found
		end
	end
	return nil
end

local cx = {}

cx.session = {
	pane = function(_self, pane)
		return panes[pane]
	end,
	panes = function(_self)
		local list = {}
		for _, info in panes do
			table.insert(list, info)
		end
		table.sort(list, function(a, b)
			return a.pane < b.pane
		end)
		return list
	end,
	surface = function(_self, pane, opts)
		local doc = surfaces[pane]
		if doc == nil then
			return nil
		end
		local levels = if opts ~= nil and opts.depth ~= nil then opts.depth else math.huge
		if opts ~= nil and opts.root ~= nil then
			local root = find(doc.main, opts.root) or find(doc.dock, opts.root) or find(doc.layer, opts.root)
			if root == nil then
				return nil
			end
			return { surface = doc.surface, main = capped(root, levels) }
		end
		return {
			surface = doc.surface,
			main = capped(doc.main, levels),
			dock = capped(doc.dock, levels),
			layer = capped(doc.layer, levels),
		}
	end,
}

cx.layout = {
	close = function(_self, pane)
		table.insert(log, { op = "close", pane = pane })
		panes[pane] = nil
	end,
}

cx.agents = {
	list = function(_self)
		return agents
	end,
}

function cx.new_block(_self, kind, args, how, opts)
	nextPane += 1
	panes[nextPane] = { pane = nextPane, title = kind, kind = "plugin", block = kind }
	table.insert(log, { op = "new_block", pane = nextPane, kind = kind, args = args, how = how, opts = opts })
	return nextPane
end

tern = {
	json = { encode = encode, decode = decode },
	on = function(name, fn)
		handlers[name] = handlers[name] or {}
		table.insert(handlers[name], fn)
	end,
	timer = function(ms, fn)
		local entry = { ms = ms, fn = fn, cancelled = false }
		table.insert(timers, entry)
		return {
			cancel = function(_self)
				entry.cancelled = true
			end,
		}
	end,
	ui = {
		span = function(t, s)
			return { t = t, s = s }
		end,
		text = function(spans)
			return { k = "text", p = { spans = spans } }
		end,
		col = function(children)
			return { k = "col", c = children }
		end,
		card = function(head, children, props)
			local p = { head = head }
			for key, value in props or {} do
				p[key] = value
			end
			return { k = "card", p = p, c = children }
		end,
		node = function(kind, props, children)
			return { k = kind, p = props, c = children }
		end,
	},
	block = {
		define = function(id, def)
			blocks[id] = def
		end,
	},
}

fake = {
	setSurface = function(pane, doc)
		surfaces[pane] = doc
	end,
	setPane = function(info)
		panes[info.pane] = info
	end,
	removePane = function(pane)
		panes[pane] = nil
	end,
	setAgents = function(list)
		agents = list
	end,
	emit = function(name, ev)
		for _, fn in handlers[name] or {} do
			if name == "window_start" then
				fn(cx)
			else
				fn(ev, cx)
			end
		end
	end,
	tick = function()
		local due = timers
		timers = {}
		for _, entry in due do
			if not entry.cancelled then
				entry.fn(cx)
			end
		end
	end,
	pendingTimers = function()
		local count = 0
		for _, entry in timers do
			if not entry.cancelled then
				count += 1
			end
		end
		return count
	end,
	takeLog = function()
		local taken = log
		log = {}
		return encode(taken)
	end,
	openPanes = function()
		return encode(cx.session:panes())
	end,
	block = function(id, args)
		local def = blocks[id]
		local state = def.init({}, args, nil)
		return encode({ view = def.view(state, {}), title = def.title(state) })
	end,
	defined = function()
		return encode(sortedKeys(blocks))
	end,
	api = function()
		local names = {}
		local function walk(prefix, t)
			for key, value in t do
				if type(value) == "function" then
					table.insert(names, prefix .. key)
				elseif type(value) == "table" then
					walk(prefix .. key .. ".", value)
				end
			end
		end
		walk("cx.", cx)
		walk("tern.", tern)
		table.sort(names)
		return encode(names)
	end,
}
