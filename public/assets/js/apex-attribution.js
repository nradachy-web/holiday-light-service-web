/* ============================================================================
 * apex-attribution.js  (Modern Apex Strategies, attribution rails 2026-08-09)
 *
 * VENDOR THIS FILE. Copy it into each client site's own repo and serve it from
 * that site's own origin. No CDN, no hotlinking the portal copy: a client
 * site's forms must keep working even if the portal is down or the file moves,
 * and a first-party script is the only kind tracking protection leaves alone.
 * The canonical copy lives at public/apex-attribution.js in modern-apex-web.
 *
 * WHAT IT DOES
 *   1. On landing, captures Google click ids (gclid, gbraid, wbraid; Google
 *      sends gbraid/wbraid INSTEAD of gclid on much iOS traffic) and utm_*
 *      params into a first-party cookie "apx_attr", 90-day expiry. A cookie,
 *      not localStorage: WebKit deletes script-writable storage after 7 days
 *      of no interaction but honours a 90-day JS-set cookie expiry. A NEW
 *      click id overwrites the stored attribution; otherwise first touch wins.
 *   2. Exposes window.apexAttribution.attach(fields) for the site's own form
 *      handler to call AFTER its normal submit path (Web3Forms stays exactly
 *      as is; this post is additive and fire-and-forget, failures swallowed).
 *   3. Auto-reports tel: link clicks as kind call_click (stored in the ledger,
 *      never counted as a lead).
 *   4. Sends at most one heartbeat per session: token, page, and whether a
 *      click id was present. No PII, ever, on that lane.
 *   5. Sales pitch screen (2026-12-18). AI outreach agents fill estimate
 *      forms like a person would, so a honeypot never sees them; the message
 *      gives them away. window.apexAttribution.hold(fields) reads the name
 *      and message with the same rules the portal uses and, for a pitch,
 *      hands it to the portal, which stores it as not the client's lead and
 *      emails it to Modern Apex only, marked "[Held: sales pitch]". The site
 *      then sends nothing else, so the pitch never reaches the client's
 *      inbox and never fires a conversion. hold() answers true only when the
 *      portal confirmed both the row and that email; anything else (not a
 *      pitch, portal unreachable, no answer in 8 seconds) answers false and
 *      the site sends the form the normal way. It fails open: a real
 *      customer is never dropped.
 *
 * VERSION 2026-12-18b
 *
 * INSTALL
 *   <script src="/apex-attribution.js" data-token="YOUR_FORM_TOKEN"></script>
 *
 *   data-token     required. The per-client form token issued by Modern Apex.
 *                  Without it this file does nothing, silently.
 *   data-endpoint  optional. Defaults to
 *                  https://app.modernapexstrategies.com/api/lead-intake
 *
 * FORM WIRING (from the site's submit handler)
 *   var fields = { name: "...", email: "...", phone: "...", message: "..." };
 *   // isTest: true on fields is for rollout verification only.
 *
 *   // FIRST, before the normal send. A held pitch ends the submit here:
 *   // show the usual thank-you, send nothing to Web3Forms, fire no
 *   // conversion event and do not call attach().
 *   if (window.apexAttribution && window.apexAttribution.hold &&
 *       (await window.apexAttribution.hold(fields))) {
 *     showThankYou();
 *     return;
 *   }
 *
 *   // ...the site's normal form send (Web3Forms and so on), unchanged...
 *
 *   // AFTER the normal send succeeded, non-blocking:
 *   window.apexAttribution.attach(fields);   // Promise<boolean>, see submit()
 *
 * Give hold() and attach() the SAME name and message strings, so the site and
 * the portal read the same text.
 *
 * Payloads post as text/plain so the browser never needs a CORS preflight.
 * ES2017, no dependencies, one global (window.apexAttribution).
 * ========================================================================== */
(function () {
  "use strict";

  var VERSION = "2026-12-18b";
  // How long hold() waits for the portal before the site sends the form the
  // normal way instead.
  var HOLD_TIMEOUT_MS = 8000;

  var script =
    document.currentScript ||
    document.querySelector('script[src*="apex-attribution"][data-token]');
  var token = script && script.getAttribute("data-token");
  // No token configured means this site is not wired up yet. Do nothing,
  // silently: the snippet must never break or noise up a client site.
  if (!token) return;
  var endpoint =
    (script && script.getAttribute("data-endpoint")) ||
    "https://app.modernapexstrategies.com/api/lead-intake";

  var COOKIE_NAME = "apx_attr";
  var COOKIE_MAX_AGE = 90 * 24 * 60 * 60; // 90 days, in seconds
  var UTM_KEYS = [
    "utm_source",
    "utm_medium",
    "utm_campaign",
    "utm_term",
    "utm_content",
  ];

  function readCookie(name) {
    var pairs = document.cookie ? document.cookie.split(";") : [];
    for (var i = 0; i < pairs.length; i++) {
      var pair = pairs[i];
      var eq = pair.indexOf("=");
      if (eq < 0) continue;
      if (pair.slice(0, eq).trim() === name) {
        try {
          return decodeURIComponent(pair.slice(eq + 1));
        } catch (e) {
          return null;
        }
      }
    }
    return null;
  }

  function writeAttr(data) {
    try {
      var value = encodeURIComponent(JSON.stringify(data));
      // First-party, SameSite=Lax, site-wide. Secure only on https so a local
      // preview of a client site still works.
      document.cookie =
        COOKIE_NAME +
        "=" +
        value +
        "; Max-Age=" +
        COOKIE_MAX_AGE +
        "; Path=/; SameSite=Lax" +
        (location.protocol === "https:" ? "; Secure" : "");
    } catch (e) {
      /* a cookie failure must never surface on the site */
    }
  }

  function readAttr() {
    var raw = readCookie(COOKIE_NAME);
    if (!raw) return null;
    try {
      var parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch (e) {
      return null;
    }
  }

  // Google's own first-party click id cookie, format GCL.<timestamp>.<id>.
  // Read as a gclid fallback: gtag may hold a click id from a landing the
  // visitor made before this snippet shipped.
  function gclAwFallback() {
    var raw = readCookie("_gcl_aw");
    if (!raw) return null;
    var parts = raw.split(".");
    return parts.length >= 3 && parts[2] ? parts.slice(2).join(".") : null;
  }

  // What THIS page view carries. gclid falls back to _gcl_aw; gbraid/wbraid
  // only ever arrive as URL params.
  function captureFromUrl() {
    var params;
    try {
      params = new URLSearchParams(location.search);
    } catch (e) {
      params = { get: function () { return null; } };
    }
    var utms = {};
    var hasUtms = false;
    for (var i = 0; i < UTM_KEYS.length; i++) {
      var v = params.get(UTM_KEYS[i]);
      if (v) {
        utms[UTM_KEYS[i]] = v;
        hasUtms = true;
      }
    }
    return {
      gclid: params.get("gclid") || gclAwFallback(),
      gbraid: params.get("gbraid"),
      wbraid: params.get("wbraid"),
      utms: utms,
      hasUtms: hasUtms,
    };
  }

  var fresh = captureFromUrl();
  var freshClickId = fresh.gclid || fresh.gbraid || fresh.wbraid;

  // Store or refresh the attribution. The rule: a NEW click id overwrites
  // (the latest ad click is the touch Google will bill), otherwise first
  // touch wins and a plain organic revisit never clobbers it. Re-writing the
  // stored value on every visit is what actually renews the 90-day expiry.
  (function persist() {
    var stored = readAttr();
    var storedClickId =
      stored && (stored.gclid || stored.gbraid || stored.wbraid);
    if (freshClickId && freshClickId !== storedClickId) {
      writeAttr({
        gclid: fresh.gclid || null,
        gbraid: fresh.gbraid || null,
        wbraid: fresh.wbraid || null,
        utms: fresh.utms,
        landingPage: location.href,
        referrer: document.referrer || null,
        firstSeenAt: new Date().toISOString(),
      });
    } else if (stored) {
      writeAttr(stored);
    } else if (freshClickId || fresh.hasUtms) {
      writeAttr({
        gclid: fresh.gclid || null,
        gbraid: fresh.gbraid || null,
        wbraid: fresh.wbraid || null,
        utms: fresh.utms,
        landingPage: location.href,
        referrer: document.referrer || null,
        firstSeenAt: new Date().toISOString(),
      });
    }
  })();

  function uuid() {
    try {
      if (window.crypto && window.crypto.randomUUID) {
        return window.crypto.randomUUID();
      }
      if (window.crypto && window.crypto.getRandomValues) {
        var bytes = new Uint8Array(16);
        window.crypto.getRandomValues(bytes);
        bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
        bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
        var hex = [];
        for (var i = 0; i < 16; i++) {
          hex.push((bytes[i] + 0x100).toString(16).slice(1));
        }
        return (
          hex.slice(0, 4).join("") +
          "-" +
          hex.slice(4, 6).join("") +
          "-" +
          hex.slice(6, 8).join("") +
          "-" +
          hex.slice(8, 10).join("") +
          "-" +
          hex.slice(10, 16).join("")
        );
      }
    } catch (e) {
      /* fall through to the weak generator */
    }
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0;
      return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

  // Attribution block for a lead payload: the stored first touch when one
  // exists, else whatever this page view carries.
  function attributionBlock() {
    var stored = readAttr();
    var src = stored || {
      gclid: fresh.gclid || null,
      gbraid: fresh.gbraid || null,
      wbraid: fresh.wbraid || null,
      utms: fresh.utms,
      landingPage: location.href,
      referrer: document.referrer || null,
      firstSeenAt: new Date().toISOString(),
    };
    var out = {
      gclid: src.gclid || "",
      gbraid: src.gbraid || "",
      wbraid: src.wbraid || "",
      referrer: src.referrer || "",
      landingPage: src.landingPage || "",
      firstSeenAt: src.firstSeenAt || "",
    };
    var utms = src.utms || {};
    for (var i = 0; i < UTM_KEYS.length; i++) {
      out[UTM_KEYS[i]] = utms[UTM_KEYS[i]] || "";
    }
    return out;
  }

  function leadPayload(kind, fields, isTest) {
    var p = {
      token: token,
      kind: kind,
      submissionId: uuid(),
      occurredAt: new Date().toISOString(),
      // Full URL, not a bare path: the server derives the site host from it
      // for the heartbeat counters, and a path alone has no host.
      page: location.href,
      fields: fields || {},
      attribution: attributionBlock(),
      company: "", // honeypot; a human's payload leaves it empty
    };
    if (isTest) p.isTest = true;
    return p;
  }

  // text/plain keeps both senders preflight-free cross-origin posts. The
  // endpoint parses the body as JSON regardless of content type.
  function sendViaBeacon(payload) {
    try {
      var body = JSON.stringify(payload);
      if (navigator.sendBeacon) {
        navigator.sendBeacon(endpoint, new Blob([body], { type: "text/plain" }));
      } else if (window.fetch) {
        fetch(endpoint, { method: "POST", body: body, keepalive: true }).catch(
          function () {}
        );
      }
    } catch (e) {
      /* fire and forget, always */
    }
  }

  // Resolves { ok, forwarded } where ok is true only when the portal answered
  // 200 {ok:true}, and forwarded mirrors the portal's report of the client
  // email copy (undefined when the client has none configured). The sendBeacon
  // fallback can queue a request but never confirm it, so it resolves ok
  // false. Never rejects.
  function sendViaFetch(payload) {
    var fail = { ok: false };
    try {
      var body = JSON.stringify(payload);
      if (window.fetch) {
        // keepalive lets the POST survive an immediate navigation after
        // submit, the normal fate of a thank-you redirect.
        return fetch(endpoint, { method: "POST", body: body, keepalive: true })
          .then(function (res) {
            if (!res.ok) return fail;
            return res
              .json()
              .then(function (j) {
                if (!j || j.ok !== true) return fail;
                return {
                  ok: true,
                  forwarded: typeof j.forwarded === "boolean" ? j.forwarded : undefined,
                  held: j.held === true,
                };
              })
              .catch(function () {
                return fail;
              });
          })
          .catch(function () {
            return fail;
          });
      } else if (navigator.sendBeacon) {
        navigator.sendBeacon(endpoint, new Blob([body], { type: "text/plain" }));
      }
    } catch (e) {
      /* never let attribution break a form */
    }
    return window.Promise ? Promise.resolve(fail) : undefined;
  }

  // ── Heartbeat: once per session, no PII ───────────────────────────────────
  // Proves the snippet RUNS (a presence check only proves it is pasted), and
  // heartbeats carrying a click id are the real count of ad visits reaching
  // the site. sessionStorage can throw in some private modes; then we simply
  // skip the beat rather than risk a double count.
  (function heartbeat() {
    try {
      if (sessionStorage.getItem("apx_hb_sent")) return;
      sessionStorage.setItem("apx_hb_sent", "1");
      sendViaBeacon({
        token: token,
        kind: "heartbeat",
        submissionId: uuid(),
        occurredAt: new Date().toISOString(),
        page: location.href,
        clickIdPresent: !!freshClickId,
        company: "",
      });
    } catch (e) {
      /* no storage, no beat */
    }
  })();

  // ── tel: clicks -> kind call_click ────────────────────────────────────────
  // Stored in the ledger as "call attempts from your website", never counted
  // as a lead. Capture phase so a site's own stopPropagation cannot hide the
  // click; sendBeacon because the tap usually navigates to the dialer.
  document.addEventListener(
    "click",
    function (ev) {
      try {
        var el = ev.target;
        if (!el || !el.closest) return;
        var anchor = el.closest('a[href^="tel:"]');
        if (!anchor) return;
        sendViaBeacon(leadPayload("call_click", {}, false));
      } catch (e) {
        /* never interfere with the call itself */
      }
    },
    true
  );

  // ── Sales pitch screen ────────────────────────────────────────────────────
  // The rules between the markers are GENERATED from src/lib/lead-screen.ts in
  // modern-apex-web by scripts/build-site-lead-screen.ts. Never edit them
  // here: change the rule there, run the script, then vendor this file again.
  // Each rule: [id, field (0 name and message, 1 name only), weight, group,
  // pattern]. Rules that share a group count once, at the highest weight.
  // lead-screen:begin
  var PITCH_THRESHOLD = 2;
  var PITCH_RULES = [
    ["not_a_request", 0, 2, null, /\b(?:not|isn['\u2019]?t|is not) (?:a|an) (?:service |customer |job |sales )?(?:request|inquiry|enquiry|pitch)\b/i],
    ["contact_form_apology", 0, 2, null, /\b(?:sorry|apologi[sz]e|excuse)\b[^.!?]{0,40}\b(?:contact|website|web) form\b/i],
    ["note_for_owner", 0, 2, null, /\b(?:question|note|message) for (?:the )?(?:business )?owner\b/i],
    ["built_for_you", 0, 2, null, /\b(?:built|made|created|designed|put together|mocked up)\b[^.!?]{0,40}\b(?:website|web site|landing page|page|demo|preview|ad|agent|receptionist|mock-?up|tool|app|bot)\b[^.!?]{0,40}\bfor (?:you|your (?:business|company|team))\b/i],
    ["ai_product", 0, 2, null, /\b(?:ai|a\.i\.) (?:receptionist|agent|assistant|voice|chatbot|system|tool|phone|labs|sales rep|employee|caller|setter)\b|\bchatbot\b/i],
    ["opt_out", 0, 2, null, /\b(?:reply|respond)(?: back)?(?: with)? ["'\u201c\u2018]?stop\b(?! (?:by|in|at|over))|\bstop["'\u201d\u2019]? to (?:opt[- ]?out|unsubscribe|be removed)\b|\boptout\b/i],
    ["your_business", 0, 1, "weak", /\byour (?:business|company|website|web site|google (?:business )?(?:profile|listing)|listing|online (?:presence|reputation)|callers|visitors|competitors|brand|marketing|rankings?)\b/i],
    ["hi_team", 0, 1, "weak", /(?:^|\n|: )(?:hi|hello|hey|dear)\b[^\n,.!?]{0,70}\bteam\b/i],
    ["came_across", 0, 1, "weak", /\b(?:i|we) (?:came across|stumbled (?:on|upon|across)|was looking at|were looking at|had a look at|ran a (?:live |quick )?search)\b/i],
    ["intro", 0, 1, "weak", /\b(?:i['\u2019]m|i am|this is|my name is) [a-z]+(?: [a-z]+)? (?:from|with|at|over at|here at) [a-z0-9]/i],
    ["send_it_over", 0, 1, null, /\b(?:permission to send|ok(?:ay)? (?:if|to) (?:i )?sen[dt] (?:it|this|you)|can i send you (?:the|a|my) (?:link|video|demo|preview|mock-?up|proposal)|ready to (?:run|go live|launch))\b/i],
    ["call_ask", 0, 1, null, /\b(?:worth (?:a|your) (?:quick |short )?(?:call|chat|conversation|look|few minutes|minute|time)|open to (?:a |an )?(?:quick |short )?(?:call|chat|conversation|idea)|(?:book|schedule|set up) (?:a |an )?(?:quick |short )?(?:demo|meeting|discovery call|strategy call|zoom)|book (?:a )?time (?:with me|on my calendar|to chat)|introductory (?:conversation|call|chat|meeting)|calendly\.com|(?:reply|respond|write)(?: back)?(?: with)?(?: a)? ["'\u201c\u2018]?yes)\b/i],
    ["free_thing", 0, 1, null, /\bfree (?:\w+ ){0,2}(?:demo|trial|audit|report|ad|ads|website|preview|mock-?up|analysis|seo|listing)\b/i],
    ["we_help", 0, 1, null, /\b(?:we|i) (?:help|work with|partner with) (?:\w+ ){0,3}(?:businesses|business owners|owners|companies|contractors|landscapers|plumbers|detailers|brands|shops|realtors|property managers|builders|roofers|electricians|restaurants|dealers|dealerships|firms)\b/i],
    ["i_built", 0, 1, null, /\b(?:i|we)(?:['\u2019]ve| have)? (?:just |already )?(?:put together|built|made|created|designed|mocked up|spent [^.!?]{0,30}making)\b[^.!?]{0,60}\b(?:website|web site|landing page|ad|ads|demo|preview|mock-?up|ai agent|receptionist|version of your|tool (?:that|which|to)|app|bot)\b/i],
    ["video_pitch", 0, 1, null, /\b(?:recorded|made|put together) (?:a |you a )?(?:quick |short |personal(?:i[sz]ed)? )?(?:video|loom) (?:explaining|showing|for you|for your)\b|\b(?:video|loom|walkthrough) (?:showing|explaining) (?:you )?(?:exactly )?(?:how|what) (?:i|we)(?:['\u2019]d| would| can| could| will) (?:do|help|get|fix|grow|improve|handle|set)\b/i],
    ["follow_up_pitch", 0, 1, null, /\b(?:it['\u2019]s [a-z]+ again|sent (?:you )?a note through your|did you (?:see|get) (?:it|my (?:note|message))|interested in (?:the|my|our) offer)\b/i],
    ["no_cost", 0, 1, null, /\b(?:no (?:cost|obligation|strings attached|upfront)|costs you nothing|(?:take|charge) no commission|(?:set (?:it|one|this) up|build it) for free|try (?:it |us )?free for \d+ days|try it (?:free )?for \d+ days|\d+[- ]day (?:free )?trial|cancel (?:at )?any ?time|a month and you can cancel)\b/i],
    ["crew_out", 0, 1, null, /\b(?:when|while) (?:your|the) (?:whole )?(?:crew|team|plumbers|techs?|guys|staff) (?:is|are) (?:all )?(?:out|busy)\b|\bout on (?:a )?(?:jobs?|calls?)\b/i],
    ["vendor_intro", 0, 1, null, /\b(?:introduce (?:our|my|myself|you to)|we (?:make|manufacture|supply|distribute) [a-z]|our (?:free )?(?:\w+ ){0,2}(?:pages?|platform|app|software|tool|network) (?:let|lets|help|helps|puts?|gets?)\b)/i],
    ["results_promise", 0, 1, null, /\b(?:do (?:the same|it|this) for you|i['\u2019]?m confident (?:i|we) can|within \d+ (?:days|weeks)\b[^.!?\n]{0,15}\bguaranteed?|guaranteed (?:results|rankings?|leads|calls)|or you don['\u2019]?t pay)\b/i],
    ["trial_offer", 0, 1, null, /\b(?:so you can try it|try it (?:out )?on real|keep it or (?:leave it|not)|decide if you want to keep)\b/i],
    ["vendor_pricing", 0, 1, null, /\bplans? (?:start(?:ing)? )?(?:from|at) (?:just )?\$\d/i],
    ["company_offers", 0, 1, null, /\b(?:llc|inc|ltd|corp)\.? (?:offers|provides|specializes in|delivers)\b|\b(?:we|our (?:team|company|firm)) (?:also )?(?:provide|offer|deliver)s? (?:[\w&-]+,? ){0,8}services? (?:for your|to (?:contractors|businesses|companies))\b/i],
    ["b2b_services", 0, 1, null, /\b(?:(?:quantity |material )?take-?offs?|estimating (?:and|services)|estimation (?:services|and)|shop drawings? (?:and|services)|drafting (?:services|support)|capability statement|freelance (?:writer|designer|developer|editor|photographer|videographer)|blog posts?|press releases?|thought leadership|writing projects?|franchising|franchised (?:more|over)|franchise (?:concepts?|opportunit(?:y|ies)|creator))\b/i],
    ["seo", 0, 1, null, /\b(?:seo|search engine optimi[sz]ation|backlinks?|keywords?|first page of google|page one of google|google maps (?:ranking|results)|rank(?:ing|ed)? (?:higher|first|#\s?\d+|number one|on (?:page|google))|spot #\s?\d+|show up first|seen first|(?:in|into|to) the top (?:3|three|5|five|10|ten)|top (?:3|three|5|five|10|ten) (?:google|search|map)|position #\s?\d+|not (?:currently )?(?:showing up|ranking|appearing) (?:in|on) (?:the )?(?:top|google|search|maps|first page)|map pack|local pack|in front of (?:people|customers|buyers) (?:already )?searching|searching for what you (?:sell|offer))\b/i],
    ["web_design", 0, 1, null, /\b(?:web ?(?:site )?(?:design|redesign|developer|development|refresh)|redesign (?:and refresh )?(?:your|their) (?:web)?sites?|look and feel|phone[- ]friendly|mobile[- ]friendly|phone-first|new version of your|(?:a|your) new website|website services)\b/i],
    ["phone_answering", 0, 1, null, /\b(?:receptionist|answering service|never miss (?:a|another) call|losing (?:calls|jobs|customers)|calls? to voicemail|who answers the (?:phone|next call)|handles? (?:a|every|each|your) call(?:ers?|s)?|answer the phone out on a job|discount (?:with a deadline|that runs out)|text them a (?:discount|coupon))\b/i],
    ["growth", 0, 1, null, /\b(?:digital (?:marketing|growth|agency)|marketing (?:agency|services|company|partner)|growth partner|lead gen(?:eration)?|(?:more|new|qualified|exclusive) (?:leads|calls|jobs|clients)|social media (?:management|marketing)|reddit|your banner|high-intent|(?:find|get|win|bring|land|attract|discover|reach) (?:you )?(?:new|more|potential) customers|find leads|track competitors)\b/i],
    ["reviews", 0, 1, null, /\b(?:(?:boost|increase|grow|get you more) (?:your )?(?:google )?(?:reviews|ratings?|stars)|reviews? (?:management|boost)|(?:only (?:has|have)|(?:has|have) only) \d+ reviews|despite having \d+ (?:positive )?reviews|rating suppression|review signals|higher-rated competitors?)\b/i],
    ["money_offer", 0, 2, null, /\b(?:working capital|business (?:funding|loans?|line of credit)|family office|synergy|no equity|bank hoops|merchant (?:services|processing)|credit card processing|qualif(?:y|ies) for up to \$[\d,.]+[km]? (?:on|in) (?:a |an )?(?:line of credit|funding|financing|capital|loan)|not credit score|won['\u2019]?t (?:touch|affect|impact|hurt) your credit)\b/i],
    ["money", 0, 1, null, /\bprivate (?:group|equity|investors?|credit)\b/i],
    ["investor_pitch", 0, 2, null, /\b(?:backing|invest(?:ing)? in|fund(?:ing)?) (?:\w+ ){0,3}(?:contractors|businesses|companies|owners|operators)\b|\bback [^.!?]{0,40}\bprivately\b/i],
    ["admin_help", 0, 1, null, /\b(?:virtual (?:assistant|team|hand)|trained va|crm|automat(?:e|ing) (?:parts of )?your|admin(?:istrative)? (?:work|tasks|help)|paperwork)\b/i],
    ["listing_scam", 0, 2, null, /\b(?:claim your (?:free )?(?:listing|profile|page)|add your business (?:to (?:it|our (?:directory|catalogue?|catalog|listings?|site|website|platform))|yourself)|listing on [a-z0-9-]+\.(?:com|net|org|io|co)|business award|award (?:candidate|winner|nominee)|requesting (?:landscapers|plumbers|contractors|pros) to quote|per accepted hour|first-person video)\b/i],
    ["link", 0, 1, "weak", /(?:https?:\/\/|www\.)[a-z0-9]|(?:^|[\s(])[a-z0-9-]{2,}\.(?:com|net|io|co|ai|pro|org|site)\b/i],
    ["business_name", 1, 1, null, /\b(?:marketing|media|digital|seo|promotions?|sites|solutions|agency|studio|labs?|consulting|software|systems|growth|leads|web|team)\b/i],
  ];
  // lead-screen:end

  // Mirrors screenLead() in src/lib/lead-screen.ts. Pure, never throws.
  function screenPitch(name, message) {
    var n = String(name || "").slice(0, 400);
    var text = n + "\n" + String(message || "").slice(0, 4000);
    var hits = [];
    var groupBest = {};
    var score = 0;
    for (var i = 0; i < PITCH_RULES.length; i++) {
      var rule = PITCH_RULES[i];
      var subject = rule[1] === 1 ? n : text;
      if (!subject || !rule[4].test(subject)) continue;
      hits.push(rule[0]);
      if (rule[3]) {
        var prev = groupBest[rule[3]] || 0;
        if (rule[2] > prev) {
          score += rule[2] - prev;
          groupBest[rule[3]] = rule[2];
        }
      } else {
        score += rule[2];
      }
    }
    return { held: score >= PITCH_THRESHOLD, score: score, hits: hits };
  }

  // ── Public API ────────────────────────────────────────────────────────────
  function cleanFields(fields) {
    fields = fields || {};
    return {
      name: typeof fields.name === "string" ? fields.name : "",
      email: typeof fields.email === "string" ? fields.email : "",
      phone: typeof fields.phone === "string" ? fields.phone : "",
      message: typeof fields.message === "string" ? fields.message : "",
    };
  }

  window.apexAttribution = {
    /** The VERSION line at the top of this file. */
    version: VERSION,
    /**
     * Would the sales pitch screen hold this submission? Reads name and
     * message only. Returns { held, score, hits }; never throws. For a site
     * that wants the verdict without the hand-off; most sites call hold().
     */
    screen: function (fields) {
      try {
        var f = cleanFields(fields);
        return screenPitch(f.name, f.message);
      } catch (e) {
        /* a screen failure must read as "not a pitch" */
      }
      return { held: false, score: 0, hits: [] };
    },
    /**
     * Call FIRST in the submit handler, before the normal form send. Resolves
     * true when the submission is a sales pitch AND the portal confirmed it
     * stored the row and emailed it to Modern Apex. On true the site shows
     * its usual thank-you and sends nothing else: no Web3Forms, no
     * conversion event, no attach(). Resolves false in every other case (not
     * a pitch, no fetch, portal error, no answer in HOLD_TIMEOUT_MS), and the
     * site carries on exactly as before. Never rejects.
     * fields: { name, email, phone, message, isTest }
     */
    hold: function (fields) {
      var no = window.Promise ? Promise.resolve(false) : undefined;
      try {
        // Without fetch the portal's answer cannot be read, so nothing can
        // be confirmed and nothing is held.
        if (!window.Promise || !window.fetch) return no;
        var f = cleanFields(fields);
        if (!screenPitch(f.name, f.message).held) return no;
        var payload = leadPayload("form", f, !!fields && fields.isTest === true);
        // Tells the portal the client never received this one, so the agency
        // copy is the only copy and must go out whatever the portal's own
        // rules say.
        payload.siteHeld = true;
        var confirmed = sendViaFetch(payload).then(function (r) {
          return !!(r && r.ok && r.held === true && r.forwarded === true);
        });
        var gaveUp = new Promise(function (resolve) {
          setTimeout(function () {
            resolve(false);
          }, HOLD_TIMEOUT_MS);
        });
        return Promise.race([confirmed, gaveUp]);
      } catch (e) {
        /* swallowed by contract: the site sends the form the normal way */
      }
      return no;
    },
    /**
     * Post one form submission to the lead ledger. Call it from the site's
     * own submit handler AFTER the normal form path; it never blocks, never
     * throws, and never touches the Web3Forms request.
     * fields: { name, email, phone, message, isTest }
     * Returns a Promise<boolean>: true when the portal confirmed the row,
     * false otherwise (never rejects). Callers that ignore the return value
     * keep the original fire-and-forget behaviour.
     */
    attach: function (fields) {
      try {
        var p = sendViaFetch(
          leadPayload("form", cleanFields(fields), !!fields && fields.isTest === true)
        );
        return p && p.then
          ? p.then(function (r) {
              return !!(r && r.ok);
            })
          : p;
      } catch (e) {
        /* swallowed by contract */
      }
      return window.Promise ? Promise.resolve(false) : undefined;
    },
    /**
     * Same post as attach(), for a site that shows its own success or failure
     * state (added 2026-09-25). Resolves { ok, forwarded }: ok is the portal's
     * confirmation of the ledger row; forwarded reports whether the portal
     * emailed the client's copy, and is undefined when the client has no
     * email forward configured. Never rejects.
     */
    submit: function (fields) {
      try {
        return sendViaFetch(
          leadPayload("form", cleanFields(fields), !!fields && fields.isTest === true)
        );
      } catch (e) {
        /* swallowed by contract */
      }
      return window.Promise ? Promise.resolve({ ok: false }) : undefined;
    },
  };
})();
