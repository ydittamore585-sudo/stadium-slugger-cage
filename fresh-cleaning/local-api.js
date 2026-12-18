/* BookedUp (formerly Fresh Cleaning Service) — web build local API.
 * LS_KEY and cleaning.* procedure names are intentionally unchanged
 * so existing on-device records (Megan) keep loading after the rename.
 *
 * The desktop app runs a local Node server and the UI talks to it over
 * tRPC at /api/trpc (superjson transformer). This script replaces that
 * server on the web build: it intercepts the app's /api/trpc fetches and
 * answers them from an on-device store in localStorage, porting the
 * desktop server's data layer (same record shapes, defaults, sorting,
 * income math, and recurring-appointment logic).
 *
 * Single user, exactly like the desktop's LOCAL_NO_AUTH mode: the one
 * local admin user owns every record. Data never leaves this device.
 */
(function () {
  "use strict";

  var LS_KEY = "freshCleaning.web.data.v1";
  // Desktop allows 7 MB receipts stored on disk. The web build stores
  // receipts on-device as data URLs inside localStorage, so the cap is
  // smaller; the error message says so plainly.
  var RECEIPT_MAX_BYTES = 1536 * 1024;
  var RECEIPT_ALLOWED_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf"];

  // ---------------------------------------------------------------- store
  function emptyData() {
    return { users: [], clients: [], appointments: [], expenses: [] };
  }
  function reviveDate(item) {
    if (item !== null && typeof item === "object") return revive(item);
    var parsed = new Date(String(item));
    return isNaN(parsed.getTime()) ? item : parsed;
  }
  function revive(value) {
    if (!value || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map(revive);
    var result = {};
    for (var key of Object.keys(value)) {
      result[key] =
        key.endsWith("At") || key === "appointmentDate" || key === "expenseDate"
          ? reviveDate(value[key])
          : revive(value[key]);
    }
    return result;
  }
  function loadData() {
    try {
      var raw = localStorage.getItem(LS_KEY);
      if (!raw) return emptyData();
      return Object.assign(emptyData(), revive(JSON.parse(raw)));
    } catch (e) {
      return emptyData();
    }
  }
  function saveData(data) {
    try {
      localStorage.setItem(LS_KEY, JSON.stringify(data));
    } catch (e) {
      throw new Error("Could not save on this device (storage full). Delete a receipt or old records and try again.");
    }
  }
  function copy(value) {
    return revive(JSON.parse(JSON.stringify(value)));
  }
  function now() {
    return new Date();
  }
  function nextId(rows) {
    return rows.reduce(function (highest, row) { return Math.max(highest, Number(row.id) || 0); }, 0) + 1;
  }
  function owned(row, userId) {
    return Number(row.userId) === Number(userId);
  }
  function ensureUser(data) {
    var user = data.users.find(function (u) { return u.openId === "local_user_admin"; });
    if (!user) {
      user = {
        id: nextId(data.users),
        openId: "local_user_admin",
        name: "Local Admin",
        email: "admin@local.domain",
        loginMethod: "local",
        role: "admin",
        defaultMileageRate: "0.70",
        createdAt: now(),
        updatedAt: now(),
        lastSignedIn: now(),
      };
      data.users.push(user);
      saveData(data);
    }
    return user;
  }
  function currentUserId() {
    return ensureUser(loadData()).id;
  }

  // ------------------------------------------------------- data layer
  // Ported from the desktop server bundle (dist/index.cjs).
  function getClientsByUserId(userId) {
    return loadData().clients
      .filter(function (row) { return owned(row, userId); })
      .sort(function (a, b) { return a.name.localeCompare(b.name); })
      .map(copy);
  }
  function createClient(input) {
    var data = loadData();
    var row = Object.assign({}, input, {
      roundtripMiles: input.roundtripMiles != null ? input.roundtripMiles : null,
      travelNotes: input.travelNotes != null ? input.travelNotes : null,
      id: nextId(data.clients),
      defaultRate: input.defaultRate != null ? input.defaultRate : "150.00",
      createdAt: now(),
      updatedAt: now(),
    });
    data.clients.push(row);
    saveData(data);
    return copy(row);
  }
  function updateClient(userId, id, changes) {
    var data = loadData();
    var row = data.clients.find(function (item) { return Number(item.id) === Number(id) && owned(item, userId); });
    if (!row) throw new Error("Client not found");
    var applied = Object.assign({}, changes);
    if (applied.roundtripMiles !== undefined) applied.roundtripMiles = applied.roundtripMiles != null ? applied.roundtripMiles : null;
    if (applied.travelNotes !== undefined) applied.travelNotes = applied.travelNotes != null ? applied.travelNotes : null;
    Object.assign(row, applied, { updatedAt: now() });
    saveData(data);
    return copy(row);
  }
  function deleteClient(userId, id) {
    var data = loadData();
    data.clients = data.clients.filter(function (row) { return !(Number(row.id) === Number(id) && owned(row, userId)); });
    saveData(data);
    return { success: true };
  }
  function getAppointmentsByUserId(userId) {
    var data = loadData();
    return data.appointments
      .filter(function (row) { return owned(row, userId); })
      .sort(function (a, b) { return new Date(b.appointmentDate).getTime() - new Date(a.appointmentDate).getTime(); })
      .map(function (row) {
        var client = data.clients.find(function (c) { return Number(c.id) === Number(row.clientId); });
        return Object.assign(copy(row), {
          clientName: client ? client.name : undefined,
          clientAddress: client ? client.address : undefined,
        });
      });
  }
  function createAppointment(input) {
    var data = loadData();
    var row = Object.assign({}, input, {
      id: nextId(data.appointments),
      durationHours: input.durationHours != null ? input.durationHours : "3.0",
      amount: input.amount != null ? input.amount : "150.00",
      status: input.status != null ? input.status : "pending",
      paymentStatus: input.paymentStatus != null ? input.paymentStatus : "unpaid",
      serviceNotes: input.serviceNotes != null ? input.serviceNotes : null,
      createdAt: now(),
      updatedAt: now(),
    });
    data.appointments.push(row);
    saveData(data);
    return copy(row);
  }
  function updateAppointment(userId, id, changes) {
    var data = loadData();
    var row = data.appointments.find(function (item) { return Number(item.id) === Number(id) && owned(item, userId); });
    if (!row) throw new Error("Appointment not found");
    Object.assign(row, changes, { updatedAt: now() });
    saveData(data);
    return copy(row);
  }
  function deleteAppointment(userId, id) {
    var data = loadData();
    data.appointments = data.appointments.filter(function (row) { return !(Number(row.id) === Number(id) && owned(row, userId)); });
    saveData(data);
    return { success: true };
  }
  function buildRecurringDates(startDate, frequency, count) {
    var dates = [];
    var current = new Date(startDate);
    var anchorDay = current.getDate();
    var anchorIsMonthEnd = anchorDay === new Date(current.getFullYear(), current.getMonth() + 1, 0).getDate();
    for (var i = 0; i < count; i++) {
      dates.push(new Date(current));
      if (frequency === "weekly") {
        current.setDate(current.getDate() + 7);
      } else if (frequency === "biweekly") {
        current.setDate(current.getDate() + 14);
      } else {
        current.setDate(1);
        current.setMonth(current.getMonth() + 1);
        var lastDay = new Date(current.getFullYear(), current.getMonth() + 1, 0).getDate();
        current.setDate(anchorIsMonthEnd ? lastDay : Math.min(anchorDay, lastDay));
      }
    }
    return dates;
  }
  function createRecurring(userId, input) {
    var existing = getAppointmentsByUserId(userId);
    var existingKeys = new Set(
      existing
        .filter(function (a) { return a.clientId === input.clientId; })
        .map(function (a) { return a.clientId + ":" + new Date(a.appointmentDate).getTime(); })
    );
    var dates = buildRecurringDates(input.startDate, input.frequency, input.count)
      .filter(function (d) { return !existingKeys.has(input.clientId + ":" + d.getTime()); });
    var created = 0;
    for (var apptDate of dates) {
      createAppointment({
        userId: userId,
        clientId: input.clientId,
        appointmentDate: apptDate,
        durationHours: input.durationHours,
        amount: input.amount,
        status: "pending",
        paymentStatus: "unpaid",
        serviceNotes: input.serviceNotes != null ? input.serviceNotes : null,
      });
      created++;
    }
    return { success: true, count: created, skippedDuplicates: input.count - created };
  }
  function getExpensesByUserId(userId) {
    return loadData().expenses
      .filter(function (row) { return owned(row, userId); })
      .sort(function (a, b) { return new Date(b.expenseDate).getTime() - new Date(a.expenseDate).getTime(); })
      .map(copy);
  }
  function createExpense(input) {
    var data = loadData();
    var row = Object.assign({}, input, {
      id: nextId(data.expenses),
      createdAt: now(),
      updatedAt: now(),
      notes: input.notes != null ? input.notes : null,
      receiptUrl: input.receiptUrl != null ? input.receiptUrl : null,
    });
    data.expenses.push(row);
    saveData(data);
    return copy(row);
  }
  function updateExpense(userId, id, changes) {
    var data = loadData();
    var row = data.expenses.find(function (item) { return Number(item.id) === Number(id) && owned(item, userId); });
    if (!row) throw new Error("Expense not found");
    Object.assign(row, changes, { updatedAt: now() });
    saveData(data);
    return copy(row);
  }
  function deleteExpense(userId, id) {
    var data = loadData();
    data.expenses = data.expenses.filter(function (row) { return !(Number(row.id) === Number(id) && owned(row, userId)); });
    saveData(data);
    return { success: true };
  }
  function clearAllUserData(userId) {
    var data = loadData();
    data.appointments = data.appointments.filter(function (row) { return !owned(row, userId); });
    data.expenses = data.expenses.filter(function (row) { return !owned(row, userId); });
    data.clients = data.clients.filter(function (row) { return !owned(row, userId); });
    saveData(data);
    return { success: true };
  }
  function getIncomeSummaryByUserId(userId) {
    var data = loadData();
    var appointments = data.appointments.filter(function (row) { return owned(row, userId); });
    var expenses = data.expenses.filter(function (row) { return owned(row, userId); });
    var nowDate = new Date();
    var year = nowDate.getUTCFullYear();
    var month = nowDate.getUTCMonth();
    var day = nowDate.getUTCDate();
    var mondayOffset = (nowDate.getUTCDay() + 6) % 7;
    var weekStart = new Date(Date.UTC(year, month, day - mondayOffset));
    var weekEnd = new Date(weekStart);
    weekEnd.setUTCDate(weekEnd.getUTCDate() + 7);
    var monthly = new Map();
    var categories = new Map();
    var totalEarnings = 0, weekEarnings = 0, monthEarnings = 0, yearEarnings = 0, unpaidBalance = 0;
    var totalExpenses = 0, weekExpenses = 0, monthExpenses = 0, yearExpenses = 0;
    for (var row of appointments) {
      var amount = Number(row.amount != null ? row.amount : 0);
      var date = new Date(row.appointmentDate);
      if (row.status === "completed") {
        totalEarnings += amount;
        if (date >= weekStart && date < weekEnd) weekEarnings += amount;
        if (date.getUTCFullYear() === year && date.getUTCMonth() === month) monthEarnings += amount;
        if (date.getUTCFullYear() === year) yearEarnings += amount;
        var key = date.getUTCFullYear() + "-" + String(date.getUTCMonth() + 1).padStart(2, "0");
        monthly.set(key, (monthly.get(key) || 0) + amount);
      }
      if (row.paymentStatus === "unpaid" && row.status !== "cancelled") unpaidBalance += amount;
    }
    for (var exp of expenses) {
      var eAmount = Number(exp.amount != null ? exp.amount : 0);
      var eDate = new Date(exp.expenseDate);
      totalExpenses += eAmount;
      categories.set(exp.category, (categories.get(exp.category) || 0) + eAmount);
      if (eDate >= weekStart && eDate < weekEnd) weekExpenses += eAmount;
      if (eDate.getUTCFullYear() === year && eDate.getUTCMonth() === month) monthExpenses += eAmount;
      if (eDate.getUTCFullYear() === year) yearExpenses += eAmount;
    }
    var money = function (value) { return value.toFixed(2); };
    return {
      totalEarnings: money(totalEarnings),
      weekEarnings: money(weekEarnings),
      monthEarnings: money(monthEarnings),
      yearEarnings: money(yearEarnings),
      unpaidBalance: money(unpaidBalance),
      totalExpenses: money(totalExpenses),
      weekExpenses: money(weekExpenses),
      monthExpenses: money(monthExpenses),
      yearExpenses: money(yearExpenses),
      netProfit: money(totalEarnings - totalExpenses),
      monthlyBreakdown: Array.from(monthly.entries())
        .sort(function (a, b) { return a[0].localeCompare(b[0]); })
        .slice(-12)
        .map(function (entry) { return { month: entry[0], amount: money(entry[1]) }; }),
      categoryBreakdown: Array.from(categories.entries()).map(function (entry) {
        return { category: entry[0], amount: money(entry[1]) };
      }),
    };
  }
  function updateMileageRate(userId, defaultMileageRate) {
    var data = loadData();
    var user = data.users.find(function (row) { return Number(row.id) === Number(userId); });
    if (!user) throw new Error("User not found");
    user.defaultMileageRate = defaultMileageRate;
    user.updatedAt = now();
    saveData(data);
    return copy(user);
  }
  function uploadReceipt(input) {
    if (RECEIPT_ALLOWED_TYPES.indexOf(input.contentType) === -1) {
      throw new Error('Unsupported receipt file type "' + input.contentType + '". Allowed: PNG, JPEG, GIF, WebP, PDF.');
    }
    var b64 = String(input.base64Data || "");
    if (!b64) throw new Error("Receipt file is empty.");
    var padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
    var bytes = Math.floor((b64.length * 3) / 4) - padding;
    if (bytes > RECEIPT_MAX_BYTES) {
      throw new Error(
        "Receipt is " + (bytes / 1048576).toFixed(1) +
        " MB; the web version stores receipts on this device, so the maximum is 1.5 MB. The desktop app takes up to 7 MB."
      );
    }
    return { url: "data:" + input.contentType + ";base64," + b64 };
  }

  // ------------------------------------------------------------- router
  var procedures = {
    "system.health": function () { return { ok: true }; },
    // No notification service exists on-device; report not delivered,
    // like the desktop build does when its notify call fails.
    "system.notifyOwner": function () { return { success: false }; },
    "auth.me": function () { return copy(ensureUser(loadData())); },
    "auth.logout": function () { return { success: true }; },
    "cleaning.clients.list": function () { return getClientsByUserId(currentUserId()); },
    "cleaning.clients.create": function (input) {
      return createClient(Object.assign({}, input, { userId: currentUserId() }));
    },
    "cleaning.clients.update": function (input) {
      var rest = Object.assign({}, input); var id = rest.id; delete rest.id;
      return updateClient(currentUserId(), id, rest);
    },
    "cleaning.clients.delete": function (input) { return deleteClient(currentUserId(), input.id); },
    "cleaning.appointments.list": function () { return getAppointmentsByUserId(currentUserId()); },
    "cleaning.appointments.create": function (input) {
      return createAppointment(Object.assign({}, input, { userId: currentUserId() }));
    },
    "cleaning.appointments.update": function (input) {
      var rest = Object.assign({}, input); var id = rest.id; delete rest.id;
      return updateAppointment(currentUserId(), id, rest);
    },
    "cleaning.appointments.delete": function (input) { return deleteAppointment(currentUserId(), input.id); },
    "cleaning.appointments.createRecurring": function (input) { return createRecurring(currentUserId(), input); },
    "cleaning.income.summary": function () { return getIncomeSummaryByUserId(currentUserId()); },
    "cleaning.clearAll": function () { return clearAllUserData(currentUserId()); },
    "cleaning.expenses.list": function () { return getExpensesByUserId(currentUserId()); },
    "cleaning.expenses.create": function (input) {
      return createExpense(Object.assign({}, input, { userId: currentUserId() }));
    },
    "cleaning.expenses.update": function (input) {
      var rest = Object.assign({}, input); var id = rest.id; delete rest.id;
      return updateExpense(currentUserId(), id, rest);
    },
    "cleaning.expenses.delete": function (input) { return deleteExpense(currentUserId(), input.id); },
    "cleaning.settings.updateMileageRate": function (input) {
      return updateMileageRate(currentUserId(), input.defaultMileageRate);
    },
    "cleaning.uploadReceipt": function (input) { return uploadReceipt(input); },
  };

  // ------------------------------------------------- superjson (subset)
  // The app uses superjson as its tRPC transformer. This covers the value
  // types this app moves: plain JSON, Date, and undefined.
  function sjSerialize(value) {
    var values = {};
    function walk(v, path) {
      if (v instanceof Date) {
        values[path.join(".")] = ["Date"];
        return v.toISOString();
      }
      if (v === undefined) {
        values[path.join(".")] = ["undefined"];
        return null;
      }
      if (Array.isArray(v)) return v.map(function (x, i) { return walk(x, path.concat(i)); });
      if (v && typeof v === "object") {
        var out = {};
        for (var k of Object.keys(v)) out[k] = walk(v[k], path.concat(k));
        return out;
      }
      return v;
    }
    var json = walk(value, []);
    var out = { json: json };
    if ("" in values) {
      // Root itself is a special value: superjson uses the array form.
      var rootTypes = values[""];
      delete values[""];
      out.meta = { values: Object.keys(values).length ? [rootTypes[0], values] : rootTypes };
    } else if (Object.keys(values).length) {
      out.meta = { values: values };
    }
    return out;
  }
  function sjDeserialize(payload) {
    if (!payload || typeof payload !== "object" || !("json" in payload)) return undefined;
    var result = payload.json;
    var values = payload.meta && payload.meta.values;
    function applyType(v, type) {
      return type === "Date" ? new Date(v) : type === "undefined" ? undefined : v;
    }
    function applyMap(map) {
      for (var path of Object.keys(map)) {
        var type = map[path][0];
        if (path === "") {
          result = applyType(result, type);
          continue;
        }
        var parts = path.split(".");
        var parent = result;
        for (var i = 0; i < parts.length - 1; i++) parent = parent[parts[i]];
        parent[parts[parts.length - 1]] = applyType(parent[parts[parts.length - 1]], type);
      }
    }
    if (Array.isArray(values)) {
      // Root-level annotation: ["undefined"], ["Date"], or [type, childMap].
      result = applyType(result, values[0]);
      if (values[1] && typeof values[1] === "object") applyMap(values[1]);
    } else if (values) {
      applyMap(values);
    }
    return result;
  }

  // -------------------------------------------------------- tRPC wire
  function dispatch(url, method, bodyText) {
    var match = url.pathname.match(/\/api\/trpc\/(.+)$/);
    var paths = decodeURIComponent(match[1]).split(",");
    var isBatch = url.searchParams.get("batch") === "1";
    var inputs = {};
    try {
      if (method === "GET") {
        var raw = url.searchParams.get("input");
        if (raw) inputs = JSON.parse(raw);
      } else if (bodyText) {
        inputs = JSON.parse(bodyText);
      }
    } catch (e) {
      inputs = {};
    }
    var results = paths.map(function (path, i) {
      var input = sjDeserialize(isBatch ? inputs[String(i)] : inputs);
      var fn = procedures[path];
      if (!fn) {
        return {
          error: sjSerialize({
            message: 'No procedure found on path "' + path + '"',
            code: -32004,
            data: { code: "NOT_FOUND", httpStatus: 404, path: path },
          }),
        };
      }
      try {
        return { result: { data: sjSerialize(fn(input || {})) } };
      } catch (e) {
        return {
          error: sjSerialize({
            message: e && e.message ? e.message : "Unknown error",
            code: -32603,
            data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500, path: path },
          }),
        };
      }
    });
    return isBatch ? results : results[0];
  }


  // ------------------------------------------------- Muse receipt import
  // Muse cannot write to this phone's localStorage. It sends a link like
  //   .../fresh-cleaning/#import-expense=<base64url JSON>
  // Opening it here asks first, then logs the expense on-device.
  // Payload: {v:1,id,title,amount,expenseDate,category,notes}
  // Receipt photo itself is not in the link (too large for a URL).
  function importExpenseFromHash() {
    try {
      var m = String(window.location.hash || "").match(/#import-expense=([A-Za-z0-9_-]+)/);
      if (!m) return;
      var b64 = m[1].replace(/-/g, "+").replace(/_/g, "/");
      while (b64.length % 4) b64 += "=";
      var payload = JSON.parse(decodeURIComponent(escape(window.atob(b64))));
      var cats = ["supplies", "mileage", "equipment", "other"];
      var amount = Number(payload.amount);
      var date = new Date(payload.expenseDate);
      if (!payload.title || !isFinite(amount) || amount <= 0 || isNaN(date.getTime())) {
        window.alert("BookedUp: that receipt link was not valid, nothing was added.");
        return;
      }
      var category = cats.indexOf(payload.category) >= 0 ? payload.category : "other";
      var marker = payload.id ? "[muse-receipt:" + String(payload.id).slice(0, 64) + "]" : "";
      var existing = getExpensesByUserId(currentUserId());
      var dup = existing.some(function (e) {
        return (marker && String(e.notes || "").indexOf(marker) >= 0) ||
          (String(e.title).toLowerCase() === String(payload.title).toLowerCase() &&
           Number(e.amount) === amount &&
           new Date(e.expenseDate).toDateString() === date.toDateString());
      });
      var label = payload.title + " - $" + amount.toFixed(2) + " on " + date.toLocaleDateString() + " (" + category + ")";
      var ask = dup
        ? "BookedUp: this looks already logged:\n" + label + "\n\nAdd it again anyway?"
        : "BookedUp: add this expense?\n" + label;
      if (!window.confirm(ask)) return;
      createExpense({
        userId: currentUserId(),
        category: category,
        title: String(payload.title).slice(0, 120),
        amount: amount.toFixed(2),
        miles: null,
        ratePerMile: null,
        expenseDate: date,
        notes: [payload.notes ? String(payload.notes).slice(0, 500) : "", marker].filter(Boolean).join(" "),
        receiptUrl: null,
      });
      if (window.history && window.history.replaceState) {
        window.history.replaceState(null, "", window.location.pathname + window.location.search);
      }
      window.alert("BookedUp: expense added - " + label);
    } catch (e) {
      try { window.alert("BookedUp: could not import that receipt link, nothing was added."); } catch (_) {}
    }
  }

  // ------------------------------------------- Muse job/client import
  // Same tap-to-import pattern as receipts:
  //   #import-job=<base64url JSON>    {v:1,id,clientName,appointmentDate,
  //     amount,durationHours,status,paymentStatus,notes,address,phone}
  //   #import-client=<base64url JSON> {v:1,id,name,address,phone,email,
  //     defaultRate,notes}
  // Reads cannot return data to Muse by themselves (no server), so:
  //   #export=<base64url JSON> {v:1,type:"schedule"|"income"|"clients",
  //     days,query}
  // opens a panel with a plain-text summary and Copy/Share buttons; the
  // user pastes it back into the chat. Nothing is sent anywhere.
  function decodeHashPayload(name) {
    var m = String(window.location.hash || "").match(new RegExp("#" + name + "=([A-Za-z0-9_-]+)"));
    if (!m) return null;
    var b64 = m[1].replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4) b64 += "=";
    return JSON.parse(decodeURIComponent(escape(window.atob(b64))));
  }
  function stripHash() {
    if (window.history && window.history.replaceState) {
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
    }
  }
  function findClientByName(name) {
    var wanted = String(name || "").trim().toLowerCase();
    return getClientsByUserId(currentUserId()).find(function (c) {
      return String(c.name).trim().toLowerCase() === wanted;
    });
  }
  function importJobFromHash() {
    var payload = decodeHashPayload("import-job");
    if (!payload) return false;
    var date = new Date(payload.appointmentDate);
    var clientName = String(payload.clientName || "").trim().slice(0, 120);
    if (!clientName || isNaN(date.getTime())) {
      window.alert("BookedUp: that job link was not valid, nothing was added.");
      return true;
    }
    var amount = Number(payload.amount);
    var client = findClientByName(clientName);
    var label = clientName + " on " + date.toLocaleString() +
      (isFinite(amount) && amount > 0 ? " - $" + amount.toFixed(2) : "");
    if (!client) {
      if (!window.confirm("BookedUp: no client named \"" + clientName + "\".\nCreate that client and add this job?\n" + label)) return true;
      client = createClient({
        userId: currentUserId(), name: clientName,
        address: String(payload.address || "").slice(0, 300),
        phone: String(payload.phone || "").slice(0, 40),
        email: String(payload.email || "").slice(0, 120),
        defaultRate: isFinite(amount) && amount > 0 ? amount.toFixed(2) : "150.00",
        notes: "", roundtripMiles: null, travelNotes: null,
      });
    }
    var marker = payload.id ? "[muse-job:" + String(payload.id).slice(0, 64) + "]" : "";
    var dup = getAppointmentsByUserId(currentUserId()).some(function (a) {
      return (marker && String(a.serviceNotes || "").indexOf(marker) >= 0) ||
        (Number(a.clientId) === Number(client.id) &&
         new Date(a.appointmentDate).getTime() === date.getTime());
    });
    var ask = dup
      ? "BookedUp: this job looks already logged:\n" + label + "\n\nAdd it again anyway?"
      : "BookedUp: add this job?\n" + label;
    if (!window.confirm(ask)) return true;
    var statuses = ["pending", "completed", "cancelled"];
    createAppointment({
      userId: currentUserId(), clientId: client.id, appointmentDate: date,
      durationHours: String(payload.durationHours || "3.0").slice(0, 10),
      amount: isFinite(amount) && amount > 0 ? amount.toFixed(2) : String(client.defaultRate || "150.00"),
      status: statuses.indexOf(payload.status) >= 0 ? payload.status : "pending",
      paymentStatus: payload.paymentStatus === "paid" ? "paid" : "unpaid",
      serviceNotes: [payload.notes ? String(payload.notes).slice(0, 500) : "", marker].filter(Boolean).join(" "),
    });
    stripHash();
    window.alert("BookedUp: job added - " + label);
    return true;
  }
  function importClientFromHash() {
    var payload = decodeHashPayload("import-client");
    if (!payload) return false;
    var name = String(payload.name || "").trim().slice(0, 120);
    if (!name) {
      window.alert("BookedUp: that client link was not valid, nothing was added.");
      return true;
    }
    var existing = findClientByName(name);
    var label = name + (payload.address ? " - " + String(payload.address).slice(0, 120) : "");
    var ask = existing
      ? "BookedUp: a client named \"" + name + "\" already exists. Add another anyway?"
      : "BookedUp: add this client?\n" + label;
    if (!window.confirm(ask)) return true;
    var rate = Number(payload.defaultRate);
    createClient({
      userId: currentUserId(), name: name,
      address: String(payload.address || "").slice(0, 300),
      phone: String(payload.phone || "").slice(0, 40),
      email: String(payload.email || "").slice(0, 120),
      defaultRate: isFinite(rate) && rate > 0 ? rate.toFixed(2) : "150.00",
      notes: payload.notes ? String(payload.notes).slice(0, 500) : "",
      roundtripMiles: null, travelNotes: null,
    });
    stripHash();
    window.alert("BookedUp: client added - " + label);
    return true;
  }
  function moneyText(v) { return "$" + Number(v || 0).toFixed(2); }
  function buildExportText(payload) {
    var type = payload.type;
    var lines = [];
    if (type === "income") {
      var s = getIncomeSummaryByUserId(currentUserId());
      lines.push("BookedUp income summary (" + new Date().toLocaleDateString() + ")");
      lines.push("This week: earned " + moneyText(s.weekEarnings) + ", expenses " + moneyText(s.weekExpenses));
      lines.push("This month: earned " + moneyText(s.monthEarnings) + ", expenses " + moneyText(s.monthExpenses));
      lines.push("This year: earned " + moneyText(s.yearEarnings) + ", expenses " + moneyText(s.yearExpenses));
      lines.push("All time: earned " + moneyText(s.totalEarnings) + ", expenses " + moneyText(s.totalExpenses) + ", net " + moneyText(s.netProfit));
      lines.push("Unpaid balance: " + moneyText(s.unpaidBalance));
    } else if (type === "clients") {
      var query = String(payload.query || "").trim().toLowerCase();
      var clients = getClientsByUserId(currentUserId()).filter(function (c) {
        return !query || String(c.name).toLowerCase().indexOf(query) >= 0;
      });
      lines.push(query ? "BookedUp clients matching \"" + payload.query + "\":" : "BookedUp clients (" + clients.length + "):");
      if (!clients.length) lines.push("(none found)");
      clients.slice(0, 50).forEach(function (c) {
        lines.push("- " + c.name +
          (c.address ? " | " + c.address : "") +
          (c.phone ? " | " + c.phone : "") +
          (c.email ? " | " + c.email : "") +
          " | rate " + moneyText(c.defaultRate));
      });
    } else {
      var days = Math.min(Math.max(Number(payload.days) || 14, 1), 90);
      var start = new Date(); start.setHours(0, 0, 0, 0);
      var end = new Date(start); end.setDate(end.getDate() + days);
      var jobs = getAppointmentsByUserId(currentUserId())
        .filter(function (a) {
          var d = new Date(a.appointmentDate);
          return d >= start && d < end && a.status !== "cancelled";
        })
        .sort(function (a, b) { return new Date(a.appointmentDate) - new Date(b.appointmentDate); });
      lines.push("BookedUp schedule, next " + days + " days (" + jobs.length + " jobs):");
      if (!jobs.length) lines.push("(no jobs scheduled)");
      jobs.slice(0, 50).forEach(function (a) {
        lines.push("- " + new Date(a.appointmentDate).toLocaleString() + " | " +
          (a.clientName || "Client") + " | " + moneyText(a.amount) +
          " | " + a.status + "/" + a.paymentStatus);
      });
    }
    return lines.join("\n");
  }
  // ------------------------------------------- calendar sync (ICS)
  // Export: #export={type:"calendar",days} -> panel with Download .ics
  // (import that file into Google Calendar) + Copy. UIDs are stable per
  // job id, so re-importing updates rather than duplicating in most
  // calendar apps. Import: #import-jobs=<base64url {v:1,jobs:[...]}>
  // batch version of import-job (e.g. events Muse read from Google
  // Calendar or an .ics file); one confirm, dedupe by marker/client+time.
  function icsEscape(s) {
    return String(s || "").replace(/\\/g, "\\\\").replace(/;/g, "\\;")
      .replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
  }
  function icsDate(d) {
    return new Date(d).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  }
  function buildIcsText(payload) {
    var days = Math.min(Math.max(Number(payload.days) || 90, 1), 365);
    var start = new Date(); start.setHours(0, 0, 0, 0);
    var end = new Date(start); end.setDate(end.getDate() + days);
    var jobs = getAppointmentsByUserId(currentUserId())
      .filter(function (a) {
        var d = new Date(a.appointmentDate);
        return d >= start && d < end && a.status !== "cancelled";
      })
      .sort(function (a, b) { return new Date(a.appointmentDate) - new Date(b.appointmentDate); });
    var lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//BookedUp//Muse Connector//EN", "CALSCALE:GREGORIAN"];
    jobs.forEach(function (a) {
      var s = new Date(a.appointmentDate);
      var hours = Number(a.durationHours) > 0 ? Number(a.durationHours) : 3;
      var e = new Date(s.getTime() + hours * 3600000);
      var notes = String(a.serviceNotes || "").replace(/\[muse-[^\]]+\]/g, "").trim();
      lines.push("BEGIN:VEVENT");
      lines.push("UID:bookedup-job-" + a.id + "@muddycreekdevelopments.com");
      lines.push("DTSTAMP:" + icsDate(new Date()));
      lines.push("DTSTART:" + icsDate(s));
      lines.push("DTEND:" + icsDate(e));
      lines.push("SUMMARY:" + icsEscape("BookedUp: " + (a.clientName || "Job")));
      if (a.clientAddress) lines.push("LOCATION:" + icsEscape(a.clientAddress));
      lines.push("DESCRIPTION:" + icsEscape(
        moneyText(a.amount) + " | " + a.status + "/" + a.paymentStatus + (notes ? " | " + notes : "")));
      lines.push("END:VEVENT");
    });
    lines.push("END:VCALENDAR");
    return { text: lines.join("\r\n"), count: jobs.length, days: days };
  }
  function importJobsFromHash() {
    var payload = decodeHashPayload("import-jobs");
    if (!payload) return false;
    var jobs = Array.isArray(payload.jobs) ? payload.jobs.slice(0, 50) : [];
    var valid = jobs.filter(function (j) {
      return j && String(j.clientName || "").trim() && !isNaN(new Date(j.appointmentDate).getTime());
    });
    if (!valid.length) {
      window.alert("BookedUp: that calendar link had no valid jobs, nothing was added.");
      return true;
    }
    var preview = valid.slice(0, 10).map(function (j) {
      return "- " + new Date(j.appointmentDate).toLocaleString() + " | " + String(j.clientName).slice(0, 60);
    }).join("\n");
    if (!window.confirm("BookedUp: add " + valid.length + " job(s) from calendar?\n" + preview +
        (valid.length > 10 ? "\n...and " + (valid.length - 10) + " more" : ""))) return true;
    var added = 0, skipped = 0;
    valid.forEach(function (j) {
      var clientName = String(j.clientName).trim().slice(0, 120);
      var date = new Date(j.appointmentDate);
      var amount = Number(j.amount);
      var client = findClientByName(clientName);
      if (!client) {
        client = createClient({
          userId: currentUserId(), name: clientName,
          address: String(j.address || "").slice(0, 300),
          phone: String(j.phone || "").slice(0, 40),
          email: String(j.email || "").slice(0, 120),
          defaultRate: isFinite(amount) && amount > 0 ? amount.toFixed(2) : "150.00",
          notes: "", roundtripMiles: null, travelNotes: null,
        });
      }
      var marker = j.id ? "[muse-job:" + String(j.id).slice(0, 64) + "]" : "";
      var dup = getAppointmentsByUserId(currentUserId()).some(function (a) {
        return (marker && String(a.serviceNotes || "").indexOf(marker) >= 0) ||
          (Number(a.clientId) === Number(client.id) &&
           new Date(a.appointmentDate).getTime() === date.getTime());
      });
      if (dup) { skipped++; return; }
      var statuses = ["pending", "completed", "cancelled"];
      createAppointment({
        userId: currentUserId(), clientId: client.id, appointmentDate: date,
        durationHours: String(j.durationHours || "3.0").slice(0, 10),
        amount: isFinite(amount) && amount > 0 ? amount.toFixed(2) : String(client.defaultRate || "150.00"),
        status: statuses.indexOf(j.status) >= 0 ? j.status : "pending",
        paymentStatus: j.paymentStatus === "paid" ? "paid" : "unpaid",
        serviceNotes: [j.notes ? String(j.notes).slice(0, 500) : "", marker].filter(Boolean).join(" "),
      });
      added++;
    });
    stripHash();
    window.alert("BookedUp: " + added + " job(s) added" + (skipped ? ", " + skipped + " already there (skipped)" : "") + ".");
    return true;
  }
  function exportFromHash() {
    var payload = decodeHashPayload("export");
    if (!payload) return false;
    var isCalendar = payload.type === "calendar";
    var cal = isCalendar ? buildIcsText(payload) : null;
    var tax = payload.type === "tax" ? buildTaxExport(payload.year) : null;
    var text = isCalendar ? cal.text
      : tax ? tax.summary
      : payload.type === "unpaid" ? buildUnpaidText()
      : payload.type === "mileage" ? buildMileageText(payload.year ? Number(payload.year) : null)
      : buildExportText(payload);
    stripHash();
    var overlay = document.createElement("div");
    overlay.setAttribute("style", "position:fixed;inset:0;z-index:100000;background:rgba(20,30,22,.72);display:flex;align-items:center;justify-content:center;padding:16px;");
    var box = document.createElement("div");
    box.setAttribute("style", "background:#fff;color:#1c2a1e;border-radius:12px;max-width:560px;width:100%;padding:16px;font:14px/1.5 system-ui,-apple-system,sans-serif;");
    var title = document.createElement("div");
    title.textContent = isCalendar
      ? "BookedUp calendar file (" + cal.count + " jobs, next " + cal.days + " days)"
      : "Send this back to Muse";
    title.setAttribute("style", "font-weight:700;font-size:16px;margin-bottom:8px;");
    var pre = document.createElement("pre");
    pre.textContent = text;
    pre.setAttribute("style", "white-space:pre-wrap;word-break:break-word;background:#f2f5f0;border-radius:8px;padding:10px;max-height:50vh;overflow:auto;margin:0 0 12px;");
    var row = document.createElement("div");
    row.setAttribute("style", "display:flex;gap:8px;flex-wrap:wrap;");
    function makeButton(label, handler) {
      var b = document.createElement("button");
      b.type = "button"; b.textContent = label;
      b.setAttribute("style", "background:#2a3e2f;color:#fff;border:0;border-radius:8px;padding:10px 16px;font:600 14px system-ui,sans-serif;cursor:pointer;");
      b.addEventListener("click", handler);
      return b;
    }
    var copyBtn = makeButton("Copy", function () {
      function done() { copyBtn.textContent = "Copied - paste it in the chat"; }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done, function () { window.prompt("Copy this text:", text); });
      } else {
        window.prompt("Copy this text:", text);
      }
    });
    if (tax) {
      row.appendChild(makeButton("Download tax CSV", function () {
        downloadText("bookedup-tax-" + tax.year + ".csv", tax.csv, "text/csv");
      }));
    }
    if (isCalendar) {
      row.appendChild(makeButton("Download .ics for Google Calendar", function () {
        var blob = new Blob([text], { type: "text/calendar" });
        var a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = "bookedup-jobs.ics";
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
      }));
    }
    row.appendChild(copyBtn);
    if (navigator.share) {
      row.appendChild(makeButton("Share", function () {
        navigator.share({ title: "BookedUp", text: text }).catch(function () {});
      }));
    }
    var closeBtn = makeButton("Close", function () { overlay.remove(); });
    closeBtn.setAttribute("style", "background:#e4eae0;color:#2a3e2f;border:0;border-radius:8px;padding:10px 16px;font:600 14px system-ui,sans-serif;cursor:pointer;");
    row.appendChild(closeBtn);
    box.appendChild(title); box.appendChild(pre); box.appendChild(row);
    overlay.appendChild(box);
    document.body.appendChild(overlay);
    return true;
  }
  // --------------------------------- tools: TV, mileage, unpaid, tax,
  // recurring, before/after photos (build 20261218.5)
  // Everything stays on-device. Photos live in their OWN localStorage key
  // so they can never corrupt or bloat the main records key; if photo
  // storage fills up, jobs/clients/expenses are untouched.
  var PHOTOS_KEY = "bookedup.photos.v1";
  var PHOTO_MAX_COUNT = 24;
  function loadPhotos() {
    try {
      var rows = JSON.parse(localStorage.getItem(PHOTOS_KEY) || "[]");
      return Array.isArray(rows) ? rows : [];
    } catch (e) { return []; }
  }
  function savePhotos(rows) {
    localStorage.setItem(PHOTOS_KEY, JSON.stringify(rows));
  }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function dayLabel(d) {
    return new Date(d).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
  }
  function timeLabel(d) {
    return new Date(d).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  }
  function unpaidJobs() {
    var todayEnd = new Date(); todayEnd.setHours(23, 59, 59, 999);
    return getAppointmentsByUserId(currentUserId())
      .filter(function (a) {
        return a.paymentStatus === "unpaid" && a.status !== "cancelled" &&
          new Date(a.appointmentDate) <= todayEnd;
      })
      .sort(function (a, b) { return new Date(a.appointmentDate) - new Date(b.appointmentDate); });
  }
  function buildUnpaidText() {
    var jobs = unpaidJobs();
    var total = jobs.reduce(function (s, a) { return s + Number(a.amount || 0); }, 0);
    var lines = ["BookedUp unpaid jobs (" + jobs.length + ", total " + moneyText(total) + "):"];
    if (!jobs.length) lines.push("(nothing unpaid - all caught up)");
    jobs.forEach(function (a) {
      var days = Math.max(0, Math.floor((Date.now() - new Date(a.appointmentDate)) / 86400000));
      lines.push("- " + (a.clientName || "Client") + " | " + dayLabel(a.appointmentDate) +
        " | " + moneyText(a.amount) + " | " + days + " day(s) old" +
        (a.status === "pending" ? " | not marked completed" : ""));
      lines.push("  Reminder: Hi " + (a.clientName || "there") + ", friendly reminder about the " +
        moneyText(a.amount) + " balance for your job on " + dayLabel(a.appointmentDate) +
        ". Thanks! - BookedUp");
    });
    return lines.join("\n");
  }
  function mileageRows(year) {
    return getExpensesByUserId(currentUserId()).filter(function (e) {
      return e.category === "mileage" &&
        (!year || new Date(e.expenseDate).getFullYear() === year);
    });
  }
  function buildMileageText(year) {
    var rows = mileageRows(year);
    var miles = rows.reduce(function (s, e) { return s + Number(e.miles || 0); }, 0);
    var total = rows.reduce(function (s, e) { return s + Number(e.amount || 0); }, 0);
    var lines = ["BookedUp mileage" + (year ? " " + year : "") + ": " +
      miles.toFixed(1) + " miles, " + moneyText(total) + " (" + rows.length + " trips)"];
    rows.slice(0, 50).forEach(function (e) {
      lines.push("- " + dayLabel(e.expenseDate) + " | " + Number(e.miles || 0).toFixed(1) +
        " mi @ " + moneyText(e.ratePerMile) + "/mi | " + moneyText(e.amount) +
        (e.title ? " | " + e.title : ""));
    });
    return lines.join("\n");
  }
  function csvCell(v) {
    var s = String(v == null ? "" : v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function buildTaxExport(year) {
    year = Number(year) || new Date().getFullYear();
    var jobs = getAppointmentsByUserId(currentUserId())
      .filter(function (a) { return new Date(a.appointmentDate).getFullYear() === year && a.status !== "cancelled"; })
      .sort(function (a, b) { return new Date(a.appointmentDate) - new Date(b.appointmentDate); });
    var expenses = getExpensesByUserId(currentUserId())
      .filter(function (e) { return new Date(e.expenseDate).getFullYear() === year; })
      .sort(function (a, b) { return new Date(a.expenseDate) - new Date(b.expenseDate); });
    var earned = jobs.filter(function (a) { return a.status === "completed"; })
      .reduce(function (s, a) { return s + Number(a.amount || 0); }, 0);
    var paid = jobs.filter(function (a) { return a.paymentStatus === "paid"; })
      .reduce(function (s, a) { return s + Number(a.amount || 0); }, 0);
    var expTotal = expenses.reduce(function (s, e) { return s + Number(e.amount || 0); }, 0);
    var cats = {};
    expenses.forEach(function (e) { cats[e.category] = (cats[e.category] || 0) + Number(e.amount || 0); });
    var miles = mileageRows(year).reduce(function (s, e) { return s + Number(e.miles || 0); }, 0);
    var summary = [
      "BookedUp tax summary " + year,
      "Completed jobs: " + jobs.filter(function (a) { return a.status === "completed"; }).length +
        ", earned " + moneyText(earned) + ", marked paid " + moneyText(paid),
      "Expenses: " + moneyText(expTotal) + " (" +
        Object.keys(cats).map(function (c) { return c + " " + moneyText(cats[c]); }).join(", ") + ")",
      "Mileage: " + miles.toFixed(1) + " miles",
      "Net (earned - expenses): " + moneyText(earned - expTotal),
      "Note: mileage expense rows are included in expenses; do not deduct both the standard mileage amount and fuel for the same trips. Not tax advice.",
    ].join("\n");
    var rows = [["type", "date", "client_or_title", "category_or_status", "payment", "miles", "rate_per_mile", "amount"]];
    jobs.forEach(function (a) {
      rows.push(["job", new Date(a.appointmentDate).toISOString().slice(0, 10), a.clientName || "",
        a.status, a.paymentStatus, "", "", Number(a.amount || 0).toFixed(2)]);
    });
    expenses.forEach(function (e) {
      rows.push(["expense", new Date(e.expenseDate).toISOString().slice(0, 10), e.title || "",
        e.category, "", e.miles != null ? e.miles : "", e.ratePerMile != null ? e.ratePerMile : "",
        Number(e.amount || 0).toFixed(2)]);
    });
    return { summary: summary, csv: rows.map(function (r) { return r.map(csvCell).join(","); }).join("\r\n"), year: year };
  }
  function logMileage(miles, date, title, rate) {
    var user = ensureUser(loadData());
    var rateNum = Number(rate) > 0 ? Number(rate) : Number(user.defaultMileageRate) || 0.7;
    var amount = Math.round(miles * rateNum * 100) / 100;
    createExpense({
      userId: currentUserId(), category: "mileage",
      title: String(title || "Mileage").slice(0, 120),
      amount: amount.toFixed(2), miles: String(miles), ratePerMile: rateNum.toFixed(3),
      expenseDate: date, notes: "", receiptUrl: null,
    });
    return amount;
  }
  function importMileageFromHash() {
    var payload = decodeHashPayload("import-mileage");
    if (!payload) return false;
    var miles = Number(payload.miles);
    var date = payload.date ? new Date(payload.date + "T12:00:00") : new Date();
    if (!isFinite(miles) || miles <= 0 || isNaN(date.getTime())) {
      window.alert("BookedUp: that mileage link was not valid, nothing was added.");
      return true;
    }
    var user = ensureUser(loadData());
    var rate = Number(payload.rate) > 0 ? Number(payload.rate) : Number(user.defaultMileageRate) || 0.7;
    var label = miles + " miles on " + date.toLocaleDateString() + " @ " +
      moneyText(rate) + "/mi = " + moneyText(miles * rate) +
      (payload.title ? " (" + String(payload.title).slice(0, 80) + ")" : "");
    if (!window.confirm("BookedUp: log this mileage?\n" + label)) return true;
    logMileage(miles, date, payload.title, rate);
    stripHash();
    window.alert("BookedUp: mileage logged - " + label);
    return true;
  }
  function importRecurringFromHash() {
    var payload = decodeHashPayload("import-recurring");
    if (!payload) return false;
    var clientName = String(payload.clientName || "").trim().slice(0, 120);
    var start = new Date(payload.startDate);
    var freq = ["weekly", "biweekly", "monthly"].indexOf(payload.frequency) >= 0 ? payload.frequency : "biweekly";
    var count = Math.min(Math.max(Number(payload.count) || 6, 1), 52);
    if (!clientName || isNaN(start.getTime())) {
      window.alert("BookedUp: that recurring link was not valid, nothing was added.");
      return true;
    }
    var amount = Number(payload.amount);
    var label = count + " " + freq + " jobs for " + clientName + " starting " +
      start.toLocaleString() + (isFinite(amount) && amount > 0 ? " - " + moneyText(amount) + " each" : "");
    if (!window.confirm("BookedUp: add these recurring jobs?\n" + label)) return true;
    var client = findClientByName(clientName);
    if (!client) {
      client = createClient({
        userId: currentUserId(), name: clientName,
        address: String(payload.address || "").slice(0, 300),
        phone: String(payload.phone || "").slice(0, 40), email: "",
        defaultRate: isFinite(amount) && amount > 0 ? amount.toFixed(2) : "150.00",
        notes: "", roundtripMiles: null, travelNotes: null,
      });
    }
    var result = createRecurring(currentUserId(), {
      clientId: client.id, startDate: start, frequency: freq, count: count,
      durationHours: String(payload.durationHours || "3.0"),
      amount: isFinite(amount) && amount > 0 ? amount.toFixed(2) : String(client.defaultRate || "150.00"),
      serviceNotes: payload.notes ? String(payload.notes).slice(0, 500) : null,
    });
    stripHash();
    window.alert("BookedUp: " + result.count + " recurring job(s) added" +
      (result.skippedDuplicates ? ", " + result.skippedDuplicates + " already there (skipped)" : "") + ".");
    return true;
  }
  // TV / cast view: full-screen big-type week calendar. Open the #tv link
  // in a TV browser, or cast this tab/screen to the TV. Read-only.
  function showTvView() {
    stripHash();
    var overlay = document.createElement("div");
    overlay.setAttribute("style", "position:fixed;inset:0;z-index:100001;background:#10241a;color:#f4f8f2;font:20px/1.45 system-ui,-apple-system,sans-serif;overflow:auto;padding:3vh 4vw;box-sizing:border-box;");
    function render() {
      var start = new Date(); start.setHours(0, 0, 0, 0);
      var days = [];
      for (var i = 0; i < 7; i++) {
        var d = new Date(start); d.setDate(d.getDate() + i); days.push(d);
      }
      var jobs = getAppointmentsByUserId(currentUserId())
        .filter(function (a) { return a.status !== "cancelled"; });
      var html = '<div style="display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap">' +
        '<div style="font-size:42px;font-weight:800">BookedUp</div>' +
        '<div style="opacity:.85">' + esc(new Date().toLocaleString()) + "</div></div>";
      html += '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:14px;margin-top:18px">';
      days.forEach(function (d, i) {
        var dayJobs = jobs.filter(function (a) {
          return new Date(a.appointmentDate).toDateString() === d.toDateString();
        }).sort(function (a, b) { return new Date(a.appointmentDate) - new Date(b.appointmentDate); });
        html += '<div style="background:' + (i === 0 ? "#1d4630" : "#183527") +
          ';border-radius:14px;padding:14px;min-height:150px">' +
          '<div style="font-weight:800;font-size:22px">' + (i === 0 ? "Today" : esc(dayLabel(d))) + "</div>";
        if (!dayJobs.length) html += '<div style="opacity:.6;margin-top:8px">No jobs</div>';
        dayJobs.forEach(function (a) {
          html += '<div style="margin-top:10px"><b>' + esc(timeLabel(a.appointmentDate)) + "</b> " +
            esc(a.clientName || "Job") +
            (a.paymentStatus === "paid" ? ' <span style="color:#8fe3a8">paid</span>' : "") +
            (a.clientAddress ? '<div style="opacity:.75;font-size:16px">' + esc(a.clientAddress) + "</div>" : "") +
            "</div>";
        });
        html += "</div>";
      });
      html += "</div>";
      var unpaid = unpaidJobs();
      if (unpaid.length) {
        var total = unpaid.reduce(function (s, a) { return s + Number(a.amount || 0); }, 0);
        html += '<div style="margin-top:18px;font-size:22px">Unpaid: <b>' + moneyText(total) +
          "</b> across " + unpaid.length + " job(s)</div>";
      }
      html += '<button id="bu-tv-close" style="margin-top:22px;background:#2a3e2f;color:#fff;border:0;border-radius:10px;padding:12px 22px;font:600 18px system-ui;cursor:pointer">Close TV view</button>';
      overlay.innerHTML = html;
      var close = overlay.querySelector("#bu-tv-close");
      if (close) close.addEventListener("click", function () { clearInterval(timer); overlay.remove(); });
    }
    render();
    var timer = setInterval(render, 60000);
    document.body.appendChild(overlay);
    return true;
  }
  function downloadText(filename, text, type) {
    var blob = new Blob([text], { type: type || "text/plain" });
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
  }
  // Tools panel: one spot for TV view, mileage, unpaid, tax, recurring,
  // and before/after photos. Opened by the floating Tools button or #tools.
  function showTools(prefill) {
    prefill = prefill || {};
    var existing = document.getElementById("bu-tools");
    if (existing) existing.remove();
    var user = ensureUser(loadData());
    var overlay = document.createElement("div");
    overlay.id = "bu-tools";
    overlay.setAttribute("style", "position:fixed;inset:0;z-index:100000;background:rgba(20,30,22,.72);display:flex;align-items:flex-start;justify-content:center;padding:14px;overflow:auto;box-sizing:border-box;");
    var btn = "background:#2a3e2f;color:#fff;border:0;border-radius:8px;padding:10px 14px;font:600 14px system-ui;cursor:pointer;margin:0 6px 8px 0";
    var inp = "width:100%;box-sizing:border-box;padding:9px;border:1px solid #c9d4c4;border-radius:8px;margin:4px 0 10px;font:14px system-ui";
    var photos = loadPhotos();
    var photoHtml = photos.length ? photos.map(function (p, i) {
      return '<div style="display:inline-block;margin:0 8px 10px 0;text-align:center;vertical-align:top">' +
        '<img src="' + p.dataUrl + '" alt="" style="width:130px;height:100px;object-fit:cover;border-radius:8px;display:block">' +
        '<div style="font-size:12px;max-width:130px">' + esc(p.label) + " - " + esc(p.client || "") +
        "<br>" + esc(dayLabel(p.date)) + '</div>' +
        '<button data-del-photo="' + i + '" style="background:#e4eae0;border:0;border-radius:6px;padding:4px 10px;cursor:pointer">Delete</button></div>';
    }).join("") : "<div>No photos yet. Add a before and an after for a job.</div>";
    overlay.innerHTML =
      '<div style="background:#fff;color:#1c2a1e;border-radius:12px;max-width:600px;width:100%;padding:16px;font:14px/1.5 system-ui,-apple-system,sans-serif;box-sizing:border-box">' +
      '<div style="font-weight:800;font-size:18px;margin-bottom:10px">BookedUp Tools</div>' +
      '<button id="bu-tv" style="' + btn + '">TV / cast calendar</button>' +
      '<button id="bu-unpaid" style="' + btn + '">Unpaid reminders</button>' +
      '<button id="bu-tax" style="' + btn + '">Tax export (CSV)</button>' +
      '<div style="opacity:.8;margin-bottom:14px">TV view: open it, then cast this screen/tab to the TV, or open BookedUp with #tv in the TV browser. Read-only, refreshes every minute.</div>' +
      "<b>Log mileage</b>" +
      '<input id="bu-mi-miles" type="number" step="0.1" min="0" placeholder="Miles" style="' + inp + '">' +
      '<input id="bu-mi-title" type="text" placeholder="Trip / client (optional)" value="' + esc(prefill.client || "") + '" style="' + inp + '">' +
      '<div>Rate: ' + moneyText(user.defaultMileageRate) + '/mi (change it in app settings)</div>' +
      '<button id="bu-mi-save" style="' + btn + 'margin-top:8px">Save mileage</button>' +
      '<div id="bu-mi-out" style="white-space:pre-wrap;background:#f2f5f0;border-radius:8px;padding:10px;margin:8px 0 14px">' + esc(buildMileageText(new Date().getFullYear())) + "</div>" +
      "<b>Recurring jobs</b>" +
      '<input id="bu-rec-client" type="text" placeholder="Client name" value="' + esc(prefill.client || "") + '" style="' + inp + '">' +
      '<input id="bu-rec-date" type="datetime-local" style="' + inp + '">' +
      '<select id="bu-rec-freq" style="' + inp + '"><option value="weekly">Weekly</option><option value="biweekly" selected>Every 2 weeks</option><option value="monthly">Monthly</option></select>' +
      '<input id="bu-rec-count" type="number" min="1" max="52" value="6" style="' + inp + '">' +
      '<input id="bu-rec-amount" type="number" step="0.01" min="0" placeholder="Amount each (optional)" style="' + inp + '">' +
      '<button id="bu-rec-save" style="' + btn + '">Add recurring jobs</button>' +
      '<div style="margin:14px 0 6px"><b>Before / after photos</b> (' + photos.length + "/" + PHOTO_MAX_COUNT +
      ", stored on this device only, shrunk to save space)</div>" +
      '<input id="bu-ph-client" type="text" placeholder="Client / job" value="' + esc(prefill.client || "") + '" style="' + inp + '">' +
      '<select id="bu-ph-label" style="' + inp + '"><option value="Before"' +
      (prefill.label === "Before" ? " selected" : "") + '>Before</option><option value="After"' +
      (prefill.label === "After" ? " selected" : "") + ">After</option></select>" +
      '<input id="bu-ph-file" type="file" accept="image/*" style="margin:4px 0 10px">' +
      '<div id="bu-ph-gallery">' + photoHtml + "</div>" +
      '<button id="bu-close" style="background:#e4eae0;color:#2a3e2f;border:0;border-radius:8px;padding:10px 16px;font:600 14px system-ui;cursor:pointer;margin-top:10px">Close</button>' +
      "</div>";
    document.body.appendChild(overlay);
    function on(id, fn) { var el = overlay.querySelector(id); if (el) el.addEventListener("click", fn); }
    on("#bu-close", function () { overlay.remove(); });
    on("#bu-tv", function () { overlay.remove(); showTvView(); });
    on("#bu-unpaid", function () {
      overlay.remove();
      showTextPanel("Unpaid reminders", buildUnpaidText());
    });
    on("#bu-tax", function () {
      var t = buildTaxExport(new Date().getFullYear());
      downloadText("bookedup-tax-" + t.year + ".csv", t.csv, "text/csv");
      overlay.remove();
      showTextPanel("Tax summary " + t.year + " (CSV downloaded)", t.summary);
    });
    on("#bu-mi-save", function () {
      var miles = Number(overlay.querySelector("#bu-mi-miles").value);
      if (!isFinite(miles) || miles <= 0) { window.alert("Enter the miles first."); return; }
      var amount = logMileage(miles, new Date(), overlay.querySelector("#bu-mi-title").value.trim() || "Mileage");
      overlay.querySelector("#bu-mi-out").textContent =
        "Logged " + miles + " mi = " + moneyText(amount) + "\n" + buildMileageText(new Date().getFullYear());
      overlay.querySelector("#bu-mi-miles").value = "";
    });
    on("#bu-rec-save", function () {
      var name = overlay.querySelector("#bu-rec-client").value.trim();
      var when = overlay.querySelector("#bu-rec-date").value;
      if (!name || !when) { window.alert("Client name and first date/time are required."); return; }
      var client = findClientByName(name);
      var amount = Number(overlay.querySelector("#bu-rec-amount").value);
      if (!client) {
        if (!window.confirm('No client named "' + name + '". Create them and add the jobs?')) return;
        client = createClient({
          userId: currentUserId(), name: name.slice(0, 120), address: "", phone: "", email: "",
          defaultRate: isFinite(amount) && amount > 0 ? amount.toFixed(2) : "150.00",
          notes: "", roundtripMiles: null, travelNotes: null,
        });
      }
      var result = createRecurring(currentUserId(), {
        clientId: client.id, startDate: new Date(when),
        frequency: overlay.querySelector("#bu-rec-freq").value,
        count: Math.min(Math.max(Number(overlay.querySelector("#bu-rec-count").value) || 6, 1), 52),
        durationHours: "3.0",
        amount: isFinite(amount) && amount > 0 ? amount.toFixed(2) : String(client.defaultRate || "150.00"),
        serviceNotes: null,
      });
      window.alert(result.count + " recurring job(s) added" +
        (result.skippedDuplicates ? ", " + result.skippedDuplicates + " already there (skipped)" : "") + ".");
      overlay.remove();
    });
    overlay.querySelectorAll("[data-del-photo]").forEach(function (b) {
      b.addEventListener("click", function () {
        var rows = loadPhotos();
        rows.splice(Number(b.getAttribute("data-del-photo")), 1);
        savePhotos(rows);
        showTools(prefill);
      });
    });
    var fileInput = overlay.querySelector("#bu-ph-file");
    if (fileInput) fileInput.addEventListener("change", function () {
      var file = fileInput.files && fileInput.files[0];
      if (!file) return;
      var rows = loadPhotos();
      if (rows.length >= PHOTO_MAX_COUNT) {
        window.alert("Photo limit reached (" + PHOTO_MAX_COUNT + "). Delete old photos first - phone storage is limited.");
        return;
      }
      var img = new Image();
      var url = URL.createObjectURL(file);
      img.onload = function () {
        URL.revokeObjectURL(url);
        var scale = Math.min(1, 1024 / Math.max(img.width, img.height));
        var canvas = document.createElement("canvas");
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
        rows.push({
          label: overlay.querySelector("#bu-ph-label").value,
          client: overlay.querySelector("#bu-ph-client").value.trim().slice(0, 120),
          date: new Date().toISOString(),
          dataUrl: canvas.toDataURL("image/jpeg", 0.7),
        });
        try {
          savePhotos(rows);
        } catch (e) {
          window.alert("Could not save that photo - device storage is full. Delete old photos or receipts. Your jobs and records were not touched.");
          return;
        }
        showTools(prefill);
      };
      img.onerror = function () { URL.revokeObjectURL(url); window.alert("That file could not be read as a photo."); };
      img.src = url;
    });
    return true;
  }
  function showTextPanel(title, text, download) {
    var overlay = document.createElement("div");
    overlay.setAttribute("style", "position:fixed;inset:0;z-index:100000;background:rgba(20,30,22,.72);display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box;");
    overlay.innerHTML =
      '<div style="background:#fff;color:#1c2a1e;border-radius:12px;max-width:560px;width:100%;padding:16px;font:14px/1.5 system-ui;box-sizing:border-box">' +
      '<div style="font-weight:700;font-size:16px;margin-bottom:8px">' + esc(title) + "</div>" +
      '<pre style="white-space:pre-wrap;word-break:break-word;background:#f2f5f0;border-radius:8px;padding:10px;max-height:50vh;overflow:auto;margin:0 0 12px">' + esc(text) + "</pre>" +
      '<button id="bu-tp-copy" style="background:#2a3e2f;color:#fff;border:0;border-radius:8px;padding:10px 16px;font:600 14px system-ui;cursor:pointer;margin-right:8px">Copy</button>' +
      (download ? '<button id="bu-tp-dl" style="background:#2a3e2f;color:#fff;border:0;border-radius:8px;padding:10px 16px;font:600 14px system-ui;cursor:pointer;margin-right:8px">Download</button>' : "") +
      '<button id="bu-tp-close" style="background:#e4eae0;color:#2a3e2f;border:0;border-radius:8px;padding:10px 16px;font:600 14px system-ui;cursor:pointer">Close</button></div>';
    document.body.appendChild(overlay);
    overlay.querySelector("#bu-tp-copy").addEventListener("click", function (ev) {
      var done = function () { ev.target.textContent = "Copied - paste it in the chat"; };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done, function () { window.prompt("Copy this text:", text); });
      } else window.prompt("Copy this text:", text);
    });
    if (download) overlay.querySelector("#bu-tp-dl").addEventListener("click", function () {
      downloadText(download.filename, download.text, download.type);
    });
    overlay.querySelector("#bu-tp-close").addEventListener("click", function () { overlay.remove(); });
  }
  function addToolsButton() {
    if (!document.body || document.getElementById("bu-tools-btn")) return;
    var b = document.createElement("button");
    b.id = "bu-tools-btn";
    b.type = "button";
    b.textContent = "Tools";
    b.setAttribute("style", "position:fixed;right:12px;bottom:64px;z-index:99999;background:#2a3e2f;color:#fff;border:0;border-radius:999px;padding:10px 18px;font:700 14px system-ui;box-shadow:0 2px 10px rgba(0,0,0,.35);cursor:pointer");
    b.addEventListener("click", function () { showTools(); });
    document.body.appendChild(b);
  }

  function handleClaudeHash() {
    try {
      var hash = String(window.location.hash || "");
      if (hash === "#tv") { showTvView(); return; }
      if (hash === "#tools") { stripHash(); showTools(); return; }
      var photoPayload = decodeHashPayload("photo");
      if (photoPayload) {
        stripHash();
        showTools({ client: photoPayload.client || "", label: photoPayload.label || "Before" });
        return;
      }
      if (importMileageFromHash()) return;
      if (importRecurringFromHash()) return;
      if (importJobsFromHash()) return;
      if (importJobFromHash()) return;
      if (importClientFromHash()) return;
      if (exportFromHash()) return;
    } catch (e) {
      try { window.alert("BookedUp: could not read that Muse link, nothing was changed."); } catch (_) {}
      return;
    }
    importExpenseFromHash();
  }

  // ------------------------------------------------------------ fetch
  var originalFetch =
    typeof window.fetch === "function"
      ? window.fetch.bind(window)
      : function () { return Promise.reject(new Error("fetch is not available in this browser")); };
  window.fetch = function (input, init) {
    var urlStr = typeof input === "string" ? input : input && input.url ? input.url : String(input);
    var url;
    try {
      url = new URL(urlStr, window.location.href);
    } catch (e) {
      return originalFetch(input, init);
    }
    if (url.origin !== window.location.origin || url.pathname.indexOf("/api/trpc") === -1) {
      return originalFetch(input, init);
    }
    var method = ((init && init.method) || (input && input.method) || "GET").toUpperCase();
    var bodyPromise;
    if (init && typeof init.body === "string") {
      bodyPromise = Promise.resolve(init.body);
    } else if (input && typeof input.clone === "function" && method !== "GET") {
      bodyPromise = input.clone().text().catch(function () { return null; });
    } else {
      bodyPromise = Promise.resolve(null);
    }
    return bodyPromise.then(function (bodyText) {
      var payload = dispatch(url, method, bodyText);
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
  };

  // Make sure the local admin user exists from the first load, like the
  // desktop server auto-provisions it on the first request.
  try {
    ensureUser(loadData());
    // Export panel needs document.body; run after DOM is ready.
    if (document.body) { addToolsButton(); handleClaudeHash(); }
    else document.addEventListener("DOMContentLoaded", function () { addToolsButton(); handleClaudeHash(); });
  } catch (e) {
    /* storage unavailable (private mode): app still renders, saves fail loudly */
  }
})();
