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
      if (frequency === "biweekly") {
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
    var text = isCalendar ? cal.text : buildExportText(payload);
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
  function handleClaudeHash() {
    try {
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
    if (document.body) handleClaudeHash();
    else document.addEventListener("DOMContentLoaded", handleClaudeHash);
  } catch (e) {
    /* storage unavailable (private mode): app still renders, saves fail loudly */
  }
})();
