/* VendU — talks to the VendU backend for students-only .edu verification. */
(function () {
  var W = (window.VendU = window.VendU || {});
  var KEY = "vendu_beta_student_v1";
  try { localStorage.removeItem("vendu_pending_pw"); sessionStorage.removeItem("vendu_pending_pw"); } catch (e) {}

  var SKEY = "vendu_session_v1";
  /* The version to open comes from the page address, never from a saved value. */
  try { localStorage.removeItem("vendu_return_build"); sessionStorage.removeItem("vendu_founder_mode"); } catch (e) {}

  /* ---- signed session (proof of identity for every write) ---- */
  function saveSession(session) {
    if (!session || !session.access_token) return;
    try {
      localStorage.setItem(SKEY, JSON.stringify(session));
    } catch (e) {}
  }
  function session() {
    try {
      return JSON.parse(localStorage.getItem(SKEY) || "null");
    } catch (e) {
      return null;
    }
  }
  function clearSession() {
    try {
      localStorage.removeItem(SKEY);
    } catch (e) {}
  }
  W.saveSession = saveSession;
  W.session = session;

  function refreshSession() {
    var s = session();
    if (!s || !s.refresh_token) return Promise.resolve(null);
    return fetch((W.API_BASE || "") + "/api/public/verify/refresh", {
      method: "POST",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: s.refresh_token }),
    })
      .then(function (r) { return r.json(); })
      .then(function (res) {
        if (res && res.ok && res.session) {
          saveSession(res.session);
          return res.session.access_token;
        }
        /* Keep the remembered sign-in on temporary refresh failures. A user
           remains signed in until they explicitly choose Log out. */
        return null;
      })
      .catch(function () { return null; });
  }

  /* Refresh long-lived sessions before their short access token expires.
     The rotating refresh token remains in localStorage across app restarts. */
  function keepSessionAlive() {
    var s = session();
    if (!s || !s.refresh_token) return;
    var expiresAt = Number(s.expires_at || 0) * 1000;
    if (!expiresAt || expiresAt - Date.now() < 10 * 60 * 1000) refreshSession();
  }
  keepSessionAlive();
  setInterval(keepSessionAlive, 5 * 60 * 1000);
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") keepSessionAlive();
  });

  /* Sample (demo) version: opened only by its own address (?mode=demo).
     It runs on on-device sample data, so every call that would read or save
     live data is refused here; only sign-in and the "who am I" check pass. */
  function demoBlocked(path, body) {
    if (!W.DEMO) return false;
    if (/^\/api\/public\/(auth\/password|verify\/[a-z]+)$/.test(path)) return false;
    if (path === "/api/public/profile" && body && body.action === "me") return false;
    return true;
  }

  function request(path, body, token, retried) {
    if (demoBlocked(path, body)) {
      return Promise.resolve({ ok: false, demo: true, message: "Demo: sample data only, nothing is saved." });
    }
    var headers = { "Content-Type": "application/json" };
    if (token) headers.Authorization = "Bearer " + token;
    /* In the native shell the app is bundled locally, so API calls need the
       absolute server URL; on the web the path stays relative. */
    var url = (W.API_BASE || "") + path;
    return fetch(url, {
      referrerPolicy: "same-origin",
      method: "POST",
      cache: "no-store",
      headers: headers,
      body: JSON.stringify(body || {}),
    })
      .then(function (r) {
        return r.json().catch(function () {
          return { ok: false, message: "Something went wrong. Try again." };
        }).then(function (data) {
          /* Main is owner/admin only: the server sends everyone else to Beta. */
          if (data && data.useBeta && !W.IS_NATIVE && location.pathname.indexOf("/beta") !== 0) {
            location.replace("/beta/index.html");
          }
          /* The owner removed this address: sign it out on this device. */
          if (data && data.accessRemoved) {
            try { W.signOut(); } catch (e) {}
            if (!W.IS_NATIVE) location.replace(location.pathname);
            return data;
          }
          if (r.status === 401 && data && data.needsAuth && !retried) {
            return refreshSession().then(function (fresh) {
              if (!fresh) return data;
              return request(path, body, fresh, true);
            });
          }
          return data;
        });
      })
      .catch(function () {
        return { ok: false, message: "No connection. Check your internet and try again." };
      });
  }

  /* Unauthenticated call (public reads: search, campus lookup, verification). */
  function post(path, body) {
    return request(path, body, null, true);
  }

  /* Authenticated call — sends the session token issued at verification.
     The server trusts that token, not any email in the body. */
  function authPost(path, body) {
    var s = session();
    if (!s || !s.access_token) {
      return refreshSession().then(function (fresh) {
        if (!fresh) {
          return {
            ok: false,
            needsAuth: true,
            message: "Sign in with your school email to continue.",
          };
        }
        return request(path, body, fresh, true);
      });
    }
    return request(path, body, s.access_token, false);
  }
  W.authPost = authPost;

  W.looksLikeEdu = function (email) {
    return /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(String(email || "").trim().toLowerCase()) &&
      String(email).trim().toLowerCase().endsWith(".edu");
  };

  W.looksLikeEmail = function (email) {
    return /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(String(email || "").trim().toLowerCase());
  };

  /* Where this sign-in is being asked from, so the emailed link can say where
     to go back to: the installed app, the home-screen app or a browser. */
  function askedFrom() {
    try {
      if (W.IS_NATIVE) return "app";
      if ((window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) || navigator.standalone) return "home";
    } catch (e) {}
    return "web";
  }

  W.sendCode = function (email, build) {
    return post("/api/public/verify/send", {
      email: email,
      build: build,
      path: location.pathname,
      from: askedFrom(),
    }).then(function (res) {
      if (res && res.ok && res.lookupToken) {
        try { localStorage.setItem("vendu_verify_lookup", res.lookupToken); } catch (e) {}
      }
      return res;
    });
  };

  /* Fallback: if the student tapped the emailed link instead of typing the code,
     the auth service returns them here with tokens in the URL hash. */
  W.consumeMagicLink = function () {
    var h = location.hash || "";
    if (h.indexOf("access_token=") === -1) return null;
    var params = new URLSearchParams(h.replace(/^#/, ""));
    var token = params.get("access_token");
    history.replaceState(null, "", location.pathname + location.search);
    if (!token) return null;
    try {
      var payload = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
      if (!payload.email) return null;
      if (payload.exp && payload.exp * 1000 < Date.now()) return null;
      saveSession({
        access_token: token,
        refresh_token: params.get("refresh_token") || "",
        expires_at: Number(params.get("expires_at") || 0),
      });
      localStorage.setItem(KEY, JSON.stringify({ email: payload.email, at: Date.now() }));
      try { W.finishEmailChange(); } catch (e) {}
      return payload.email;
    } catch (e) {
      return null;
    }
  };

  W.checkCode = function (email, code, build, gradYear) {
    return post("/api/public/verify/check", {
      email: email,
      code: code,
      build: build,
      gradYear: gradYear,
    }).then(function (res) {
      if (res && res.ok) {
        saveSession(res.session);
        try {
          localStorage.setItem(
            KEY,
            JSON.stringify({ email: res.email, at: Date.now(), build: build }),
          );
        } catch (e) {}
        try { W.finishEmailChange(); } catch (e) {}
      }
      return res;
    });
  };

  /* Ask the backend whether this address finished verifying anywhere (any
     browser, phone or desktop). Unlocks devices that never saw the link. */
  W.checkVerified = function (email) {
    var lookupToken = "";
    try { lookupToken = localStorage.getItem("vendu_verify_lookup") || ""; } catch (e) {}
    return post("/api/public/verify/lookup", { lookupToken: lookupToken, email: email }).then(function (res) {
      /* The emailed link was pressed (on this or another device): the server
         signs in the device that asked for it. */
      if (res && res.ok && res.verified && res.email && (res.session || res.demo)) {
        try {
          localStorage.removeItem("vendu_verify_lookup");
        } catch (e) {}
        if (res.demo) {
          /* Tester addresses only ever open the sample version. */
          try { localStorage.setItem("vendu_beta_student_v1", JSON.stringify({ email: res.email, at: Date.now(), build: "beta" })); } catch (e) {}
          if (!W.DEMO) location.replace("/beta/index.html?mode=demo#verified");
          return false;
        }
        saveSession(res.session);
        try { localStorage.setItem(KEY, JSON.stringify({ email: res.email, at: Date.now(), build: location.pathname.indexOf("/main") === 0 ? "main" : "beta" })); } catch (e) {}
        return true;
      }
      if (res && res.verified && session() && (session().access_token || session().refresh_token)) {
        try { localStorage.removeItem("vendu_verify_lookup"); } catch (e) {}
        return true;
      }
      /* A lookup alone never unlocks the app; the emailed link/code must
         deliver a server session first. */
      return false;
    });
  };

  /* Moving to a new school email: the change only lands after the student
     opens the sign-in link sent to the new address. */
  W.startEmailChange = function (email, password) {
    return authPost("/api/public/account/email-change", { action: "start", email: email, password: password || "" });
  };
  W.finishEmailChange = function () {
    return authPost("/api/public/account/email-change", { action: "complete" }).catch(function () {
      return { ok: false };
    });
  };

  W.student = function () {
    try {
      var sess = session();
      if (!sess || !(sess.access_token || sess.refresh_token)) return null;
      return JSON.parse(localStorage.getItem(KEY) || "null");
    } catch (e) {
      return null;
    }
  };
  /* Server confirmation of the session (privileged/demo flags need this). */
  W.verifySession = function () {
    var sess = session();
    if (!sess || !(sess.access_token || sess.refresh_token)) return Promise.resolve({ ok: false });
    return authPost("/api/public/profile", { action: "me" });
  };

  W.signOut = function () {
    clearSession();
    /* Give back the owner pass for the Main page. */
    try { fetch("/api/public/auth/main-pass", { method: "DELETE", keepalive: true }).catch(function () {}); } catch (e) {}
    if (window.venduClearAccountStorage) { window.venduClearAccountStorage(); return; }
    [localStorage, sessionStorage].forEach(function (store) {
      try {
        var drop = [];
        for (var i = 0; i < store.length; i++) {
          var k = store.key(i);
          if (k && (k.indexOf("vendu_") === 0 || k.indexOf("sb-") === 0) &&
              k.indexOf("vendu_privacy") !== 0 && k.indexOf("vendu_theme") !== 0 &&
              k !== "vendu_profile_color" && k !== "vendu_app_theme") drop.push(k);
        }
        drop.forEach(function (k) { store.removeItem(k); });
      } catch (e) {}
    });
  };

  /* ---- password sign-in (set once after verifying, then log in anywhere) ---- */
  var PWKEY = "vendu_has_password_v1";
  W.hasPassword = function () {
    try { return !!localStorage.getItem(PWKEY); } catch (e) { return false; }
  };
  W.setPassword = function (password, confirm) {
    return authPost("/api/public/auth/password", {
      action: "set", password: password, confirm: confirm,
    }).then(function (r) {
      if (r && r.ok) { try { localStorage.setItem(PWKEY, "1"); } catch (e) {} }
      return r;
    });
  };
  W.loginPassword = function (email, password, build) {
    return post("/api/public/auth/password", {
      action: "login", email: email, password: password, build: build, from: askedFrom(),
    }).then(function (res) {
      if (res && res.ok && res.codeSent) {
        /* A link was emailed: keep the waiting ticket so this device unlocks
           when the link is pressed. Nothing is signed in yet. */
        try { if (res.lookupToken) localStorage.setItem("vendu_verify_lookup", res.lookupToken); } catch (e) {}
        return res;
      }
      if (res && res.ok) {
        saveSession(res.session);
        try {
          localStorage.setItem(KEY, JSON.stringify({ email: res.email, at: Date.now(), build: build }));
          if (password) localStorage.setItem(PWKEY, "1");
        } catch (e) {}
      }
      return res;
    });
  };
  W.internalVerify = function (email, code, build) {
    return post("/api/public/auth/password", {
      action: "internalVerify", email: email, code: code, build: build,
    }).then(function (res) {
      if (res && res.ok) {
        saveSession(res.session);
        try {
          localStorage.setItem(KEY, JSON.stringify({ email: res.email, at: Date.now(), build: build }));
        } catch (e) {}
      }
      return res;
    });
  };
  W.signOutEverywhere = function () {
    return authPost("/api/public/auth/password", { action: "logoutAll" })
      .then(function (r) { if (r && r.ok) W.signOut(); return r; })
      .catch(function () { return { ok: false }; });
  };

  /* ---- shared activity: bookings, reviews, referrals (cross-device) ---- */
  function myEmail() {
    var s = W.student();
    return (s && s.email) || "";
  }
  function activity(payload) {
    return authPost("/api/public/community/activity", payload);
  }
  function myActivity(payload) {
    return authPost("/api/public/community/activity", payload);
  }
  W.recordBooking = function (vendorId, service, build) {
    if (!myEmail()) return Promise.resolve({ ok: false });
    return myActivity({ action: "book", vendorId: vendorId, service: service, build: build });
  };
  W.postReview = function (vendorId, stars, body, build) {
    if (!myEmail()) return Promise.resolve({ ok: false });
    return myActivity({ action: "review", vendorId: vendorId, stars: stars, body: body, build: build });
  };
  W.vendorStats = function (vendorIds, build) {
    return activity({ action: "stats", vendorIds: vendorIds, build: build });
  };
  W.recordReferral = function (refCode, campus, build) {
    if (!myEmail() || !refCode) return Promise.resolve({ ok: false });
    return myActivity({ action: "referral", refCode: refCode, campus: campus, build: build });
  };
  W.referralCount = function (refCode, build) {
    if (!myEmail()) return Promise.resolve({ ok: false });
    return myActivity({ action: "referralCount", refCode: refCode, build: build });
  };

  /* ---- charter spots & leaderboard math (per school, live) ---- */
  W.charterStats = function (domain, refCode, build) {
    return activity({ action: "founders", domain: domain, refCode: refCode, build: build });
  };

  /* ---- appointment notifications (SMS when a text provider is connected) ---- */
  W.notifyAppointment = function (appt) {
    return authPost("/api/public/notify/appointment", {
      vendorId: appt.vendorId,
      when: appt.when,
      phone: appt.phone,
      build: appt.build,
    });
  };

  /* ---- persistent, participant-only direct messages and transactions ---- */
  W.messageAction = function (payload) {
    payload = payload || {};
    payload.build = payload.build || W.BUILD || (location.pathname.indexOf("/beta") === 0 ? "beta" : "main");
    return authPost("/api/public/messages", payload);
  };
  W.listMessages = function (build) { return W.messageAction({ action: "list", build: build }); };
  W.openConversation = function (peer, peerName, myName, build) {
    /* The other person is named by an opaque profile id, never by email. */
    var body = { action: "open", peerName: peerName, myName: myName, build: build };
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(peer || ""))) body.peerId = peer;
    else body.peerEmail = peer;
    return W.messageAction(body);
  };
  W.sendMessage = function (payload) { payload.action = "send"; return W.messageAction(payload); };
  W.markConversationRead = function (conversationId, build) { return W.messageAction({ action: "read", conversationId: conversationId, build: build }); };
  W.hideConversation = function (conversationId, build) { return W.messageAction({ action: "hide", conversationId: conversationId, build: build }); };
  W.createMessageTransaction = function (payload) { payload.action = "createTransaction"; return W.messageAction(payload); };
  W.messageTransactionAction = function (payload) { payload.action = "transactionAction"; return W.messageAction(payload); };
  /* Private attachments are fetched as the signed-in person each time; the
     server never hands out a link that could outlive their access. */
  W.messageAttachmentFile = function (conversationId, path, build) {
    if (W.DEMO) return Promise.resolve(null);
    var body = JSON.stringify({
      action: "attachmentFile", conversationId: conversationId, path: path,
      build: build || W.BUILD || (location.pathname.indexOf("/beta") === 0 ? "beta" : "main"),
    });
    function go(token, retried) {
      if (!token) return Promise.resolve(null);
      return fetch((W.API_BASE || "") + "/api/public/messages", {
        referrerPolicy: "same-origin", method: "POST", cache: "no-store",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
        body: body,
      }).then(function (r) {
        if (r.status === 401 && !retried) return refreshSession().then(function (t) { return go(t, true); });
        return r.ok ? r.blob() : null;
      });
    }
    var s = session();
    return (s && s.access_token ? go(s.access_token, false) : refreshSession().then(function (t) { return go(t, true); }))
      .catch(function () { return null; });
  };

  /* ---- account deletion (only ever deletes the signed-in student) ---- */
  W.deleteAccount = function (build) {
    return authPost("/api/public/account/delete", { build: build });
  };

  /* ---- campuses: universal .edu support, search, theming, events ---- */
  W.resolveCampus = function (emailOrDomain, patch) {
    var body = { email: emailOrDomain, domain: emailOrDomain };
    if (patch) {
      if (patch.display_name) body.display_name = patch.display_name;
      if (patch.mascot !== undefined) body.mascot = patch.mascot;
      if (patch.accent_color) body.accent_color = patch.accent_color;
    }
    return (patch ? authPost : post)("/api/public/campus/resolve", body);
  };
  W.searchSchools = function (q) {
    var query = String(q || "").trim();
    var url = "/api/public/campus/search?q=" + encodeURIComponent(query) + "&_=" + Date.now();
    return fetch(url, {
      referrerPolicy: "same-origin",
      method: "GET",
      cache: "no-store",
      headers: { "Accept": "application/json", "Cache-Control": "no-cache" },
    }).then(function (r) {
      if (!r.ok) throw new Error("School search failed");
      return r.json();
    }).catch(function () {
      return post("/api/public/campus/search", { q: query });
    });
  };
  W.campusEvents = function (domain) {
    return post("/api/public/campus/events", { domain: domain });
  };

  /* ---- live student events, interest counts, and creator notifications ---- */
  W.eventActivity = function (payload) {
    return authPost("/api/public/events/activity", payload || {});
  };

  /* ---- real profiles (saved on the server, follow you to any device) ---- */
  W.myProfile = function () { return authPost("/api/public/profile", { action: "me" }); };
  W.saveProfile = function (patch) {
    var body = patch || {};
    body.action = "save";
    return authPost("/api/public/profile", body);
  };
  W.getProfile = function (who) {
    var isId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(who || ""));
    return authPost("/api/public/profile", isId ? { action: "get", id: who } : { action: "get", email: who });
  };
  W.presencePing = function () { return authPost("/api/public/profile", { action: "ping" }); };

  /* ---- real storefronts ---- */
  W.listVendors = function (domain, build) {
    return authPost("/api/public/vendor", { action: "list", domain: domain, build: build });
  };
  W.getVendor = function (id, build) {
    return authPost("/api/public/vendor", { action: "get", id: id, build: build });
  };
  W.myVendor = function (build) {
    return authPost("/api/public/vendor", { action: "mine", build: build });
  };
  W.publishVendor = function (vendor, build) {
    var body = vendor || {};
    body.action = "publish";
    body.build = build;
    return authPost("/api/public/vendor", body);
  };
  W.renameVendor = function (shopName, build) {
    return authPost("/api/public/vendor", { action: "rename", shopName: shopName, build: build });
  };
  W.boostVendor = function (on, build) {
    return authPost("/api/public/vendor", { action: on ? "boost" : "unboost", build: build });
  };

  /* ---- real feed: posts, likes, comments ---- */
  W.listFeed = function (domain, build) {
    var s = W.student();
    return authPost("/api/public/feed", {
      action: "list", domain: domain, build: build, me: (s && s.email) || "",
    });
  };
  W.createPost = function (post_, build) {
    var body = post_ || {};
    body.action = "post";
    body.build = build;
    return authPost("/api/public/feed", body);
  };
  W.likePost = function (postId, build) {
    return authPost("/api/public/feed", { action: "like", postId: postId, build: build });
  };
  W.commentPost = function (postId, text, build, identityMode, replyTo) {
    var b = { action: "comment", postId: postId, body: text, build: build, identityMode: identityMode };
    if (replyTo) b.replyTo = replyTo;
    return authPost("/api/public/feed", b);
  };
  W.deletePost = function (postId, build) {
    return authPost("/api/public/feed", { action: "delete", postId: postId, build: build });
  };
  W.deleteComment = function (commentId, build) {
    return authPost("/api/public/feed", { action: "deleteComment", commentId: commentId, build: build });
  };
  W.markSold = function (postId, sold, build) {
    return authPost("/api/public/feed", { action: "sold", postId: postId, sold: sold, build: build });
  };

  /* ---- referrals: one permanent code per account ---- */
  W.referralMe = function (build) {
    return authPost("/api/public/referral", { action: "me", build: build });
  };
  W.creditReferral = function (code, build) {
    return authPost("/api/public/referral", { action: "credit", code: code, build: build });
  };

  /* Keep the green "using the app now" dot honest. */
  setInterval(function () {
    if (document.visibilityState === "visible" && W.student()) W.presencePing();
  }, 60000);

})();
