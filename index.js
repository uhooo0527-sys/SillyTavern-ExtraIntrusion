const MODULE = 'extra_intrusion';
const EXTRA_AVATAR = 'img/ai4.png';
const IN_CHAT = 1;
const MAX_ACTIVE = 4;

const DEFAULTS = {
    enabled: true,
    rerollRegenerates: true,
    suppressInChar: true,
    maxPerTurn: 2,
    contextMessages: 10,
    extraInstruction: '',
};

const ctx = () => SillyTavern.getContext();

function settings() {
    const store = ctx().extensionSettings;
    store[MODULE] ??= {};
    for (const [k, v] of Object.entries(DEFAULTS)) {
        if (store[MODULE][k] === undefined) store[MODULE][k] = v;
    }
    return store[MODULE];
}

function getState() {
    const meta = ctx().chatMetadata;
    meta[MODULE] ??= { extras: [] };
    meta[MODULE].extras ??= [];
    return meta[MODULE];
}

function saveState() {
    ctx().saveMetadataDebounced();
}

const lc = (s) => String(s ?? '').trim().toLowerCase();

let queue = Promise.resolve();
function runExclusive(fn) {
    const next = queue.then(fn, fn);
    queue = next.catch(() => { });
    return next;
}

function transcript(messages) {
    return messages
        .filter(m => m && !m.is_system)
        .map(m => `${m.name}: ${String(m.mes ?? '').trim()}`)
        .join('\n\n');
}

function recentMessages(endIdxInclusive) {
    const { chat } = ctx();
    const n = settings().contextMessages;
    const end = Math.min(endIdxInclusive, chat.length - 1);
    return chat.slice(Math.max(0, end - n + 1), end + 1);
}

function knownNames() {
    const c = ctx();
    const set = new Set([c.name1, c.name2]);
    for (const m of c.chat) {
        if (!m.extra?.intruder && m.name) set.add(m.name);
    }
    return [...set].filter(Boolean);
}

function parseJson(text) {
    if (!text) return null;
    const t = String(text).trim().replace(/^```(?:json)?/i, '').replace(/```\s*$/, '').trim();
    const a = t.indexOf('{');
    const b = t.lastIndexOf('}');
    if (a < 0 || b < a) return null;
    try {
        return JSON.parse(t.slice(a, b + 1));
    } catch {
        return null;
    }
}

function cleanLine(text, name) {
    let t = String(text ?? '').trim();
    const re = new RegExp('^\\s*' + String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*[:：]\\s*', 'i');
    t = t.replace(re, '').trim();
    return t;
}

async function detect(targetIdx) {
    const c = ctx();
    const st = getState();
    const history = recentMessages(targetIdx);
    const target = c.chat[targetIdx];
    if (!target) return null;

    const known = knownNames();
    const active = st.extras.map(m => ({ name: m.name, profile: m.profile }));

    const systemPrompt = [
        'You are a scene analyst for a roleplay chat between {{user}} and {{char}}.',
        'An "extra" is a minor third party who physically takes part in or is about to take part in the scene (a passerby, a thug, a clerk, a waiter, etc.).',
        'People who are only talked about, remembered, or are absent are NOT extras. {{user}}, {{char}} and the other known names are NOT extras.',
        '',
        'Analyse ONLY what the LAST message of the transcript adds, using earlier messages as context.',
        'Reply with a single JSON object and nothing else, in this exact shape:',
        '{"new_extras":[{"name":"...","profile":"..."}],"active_extras":[{"name":"...","present":true,"speaks":true}]}',
        '',
        '- new_extras: extras newly introduced by the last message. Give each a short descriptive name (e.g. "rough-looking man") and a compact profile (appearance, personality, speech style, current motive) written in the chat language.',
        '- active_extras: one entry for EVERY extra in the "Active extras" list. present=false if the extra has left the scene or can no longer plausibly interact (the characters walked away, the location or time skipped, the situation ended). speaks=true if the extra would naturally react, speak or act right after the last message.',
        '- If nothing applies use empty arrays.',
    ].join('\n');

    const userPrompt = [
        `Known names (never extras): ${known.join(', ') || '(none)'}`,
        `Active extras: ${active.length ? JSON.stringify(active) : '(none)'}`,
        '',
        'Transcript:',
        transcript(history),
        '',
        `The LAST message is by ${target.name}. Output the JSON now.`,
    ].join('\n');

    let raw;
    try {
        raw = await c.generateRaw({
            prompt: [{ role: 'user', content: userPrompt }],
            systemPrompt,
            responseLength: 800,
            trimNames: false,
        });
    } catch (err) {
        console.warn(`[${MODULE}] detect failed`, err);
        return null;
    }

    const json = parseJson(raw);
    if (!json) {
        console.warn(`[${MODULE}] detect: JSON parse failed`, raw);
        return null;
    }

    const knownSet = new Set(known.map(lc));
    const activeSet = new Set(st.extras.map(m => lc(m.name)));
    const fresh = [];
    for (const n of Array.isArray(json.new_extras) ? json.new_extras : []) {
        const name = String(n?.name ?? '').trim();
        const profile = String(n?.profile ?? '').trim();
        if (!name || !profile) continue;
        if (knownSet.has(lc(name)) || activeSet.has(lc(name))) continue;
        if (fresh.some(x => lc(x.name) === lc(name))) continue;
        fresh.push({ name, profile });
    }
    const activeOut = [];
    for (const a of Array.isArray(json.active_extras) ? json.active_extras : []) {
        const name = String(a?.name ?? '').trim();
        if (!name) continue;
        activeOut.push({ name, present: a.present !== false, speaks: a.speaks === true });
    }
    return { fresh, active: activeOut };
}

async function generateLine(extra, historyMessages) {
    const c = ctx();
    const s = settings();
    const systemPrompt = [
        'You write exactly one turn for a minor third-party character (an "extra") in an ongoing roleplay between {{user}} and {{char}}.',
        `Extra name: ${extra.name}`,
        `Extra profile: ${extra.profile}`,
        '',
        'Rules:',
        `- Write ONLY ${extra.name}'s dialogue and actions, reacting to the latest events in the scene.`,
        '- Never write dialogue, actions, thoughts or feelings of {{user}}, {{char}} or anyone else.',
        '- Match the language, formatting (for example *actions* in asterisks and "dialogue" in quotes) and tone of the existing chat.',
        '- Keep it short (1-4 sentences). Stay in character per the profile. Do not resolve the whole scene; leave room for others to respond.',
        '- Output only the turn text. No name prefix, no explanations, no meta commentary.',
        s.extraInstruction ? `\nAdditional instructions: ${s.extraInstruction}` : '',
    ].join('\n');

    const userPrompt = [
        'Recent chat:',
        transcript(historyMessages),
        '',
        `Write ${extra.name}'s next turn now.`,
    ].join('\n');

    const raw = await c.generateRaw({
        prompt: [{ role: 'user', content: userPrompt }],
        systemPrompt,
        responseLength: 400,
        trimNames: false,
    });
    const text = cleanLine(raw, extra.name);
    if (!text) throw new Error('empty extra line');
    return text;
}

async function pushExtraMessage(extra, text) {
    const c = ctx();
    const now = new Date().toISOString();
    const genId = Date.now();
    const message = {
        name: extra.name,
        is_user: false,
        is_system: false,
        send_date: now,
        mes: text,
        force_avatar: EXTRA_AVATAR,
        original_avatar: EXTRA_AVATAR,
        extra: {
            intruder: true,
            intruder_id: extra.id,
            intruder_profile: extra.profile,
            swipeable: false,
            api: 'manual',
            model: MODULE,
            gen_id: genId,
        },
        swipe_id: 0,
        swipes: [text],
        swipe_info: [{ send_date: now, gen_started: null, gen_finished: null, extra: { gen_id: genId } }],
    };
    c.chat.push(message);
    const idx = c.chat.length - 1;
    await c.eventSource.emit(c.eventTypes.MESSAGE_RECEIVED, idx, 'extension');
    c.addOneMessage(message);
    await c.eventSource.emit(c.eventTypes.CHARACTER_MESSAGE_RENDERED, idx, 'extension');
    await c.saveChat();
    return idx;
}

async function processMessage(targetIdx) {
    const s = settings();
    const st = getState();
    const det = await detect(targetIdx);
    if (!det) return;

    const speakers = [];

    for (const a of det.active) {
        const extra = st.extras.find(m => lc(m.name) === lc(a.name));
        if (!extra) continue;
        if (!a.present) {
            st.extras = st.extras.filter(m => m !== extra);
        } else if (a.speaks) {
            speakers.push(extra);
        }
    }

    const c = ctx();
    for (const n of det.fresh) {
        const extra = { id: c.uuidv4(), name: n.name, profile: n.profile };
        st.extras.push(extra);
        speakers.unshift(extra);
    }
    while (st.extras.length > MAX_ACTIVE) st.extras.shift();
    saveState();

    const turn = speakers.slice(0, Math.max(1, s.maxPerTurn));
    for (const extra of turn) {
        try {
            const history = recentMessages(ctx().chat.length - 1);
            const text = await generateLine(extra, history);
            await pushExtraMessage(extra, text);
        } catch (err) {
            console.warn(`[${MODULE}] extra line failed`, extra.name, err);
            toastr.warning(`Failed to generate a line for: ${extra.name}`, 'Extra Intrusion');
        }
    }

    updateSuppression();
    renderActiveList();
}

function updateSuppression() {
    const c = ctx();
    const s = settings();
    const extras = getState().extras;
    let text = '';
    if (s.enabled && s.suppressInChar && extras.length) {
        const names = extras.map(m => m.name).join(', ');
        text = `[Out-of-character note: the following minor third parties are voiced by a separate system: ${names}. Do not write their dialogue, actions or thoughts. React only as {{char}} to what they have already said or done.]`;
    }
    c.setExtensionPrompt(MODULE, text, IN_CHAT, 1);
}

async function onGenerationAfterCommands(type, params, dryRun) {
    const s = settings();
    if (!s.enabled || dryRun || type !== 'normal' || params?.quiet_prompt) return;
    const { chat } = ctx();
    const last = chat[chat.length - 1];
    if (!last || !last.is_user) return;
    try {
        await runExclusive(() => processMessage(chat.length - 1));
    } catch (err) {
        console.warn(`[${MODULE}] pre-generation failed`, err);
    }
}

async function onCharacterMessageRendered(mesId, type) {
    const s = settings();
    if (!s.enabled) return;
    if (type === 'command' || type === 'extension' || type === 'first_message') return;
    const { chat } = ctx();
    const m = chat[mesId];
    if (!m || m.is_user || m.is_system || m.extra?.intruder) return;
    if (mesId !== chat.length - 1) return;
    try {
        await runExclusive(() => processMessage(mesId));
    } catch (err) {
        console.warn(`[${MODULE}] post-message failed`, err);
    }
}

function barHtml() {
    return `
        <div class="extra_bar">
            <span class="extra_tag fa-solid fa-user-secret" title="Extra"></span>
            <span class="extra_btn extra_prev fa-solid fa-chevron-left" title="Previous line"></span>
            <span class="extra_count">1/1</span>
            <span class="extra_btn extra_next fa-solid fa-chevron-right" title="Next line"></span>
            <span class="extra_btn extra_reroll fa-solid fa-dice" title="Reroll this extra's line"></span>
        </div>`;
}

function updateBar(mesId) {
    const m = ctx().chat[mesId];
    const el = $(`#chat .mes[mesid="${mesId}"] .extra_bar`);
    if (!m || !el.length) return;
    const n = m.swipes?.length ?? 1;
    const i = m.swipe_id ?? 0;
    el.find('.extra_count').text(`${i + 1}/${n}`);
    el.find('.extra_prev').toggleClass('disabled', i <= 0);
    el.find('.extra_next').toggleClass('disabled', i >= n - 1);
}

function decorateMessages() {
    const { chat } = ctx();
    $('#chat .mes').each(function () {
        const mesId = Number($(this).attr('mesid'));
        const m = chat[mesId];
        if (!m?.extra?.intruder) return;
        if (!$(this).find('.extra_bar').length) {
            $(this).find('.mes_text').first().after(barHtml());
        }
        updateBar(mesId);
    });
}

function goSwipe(mesId, dir) {
    const c = ctx();
    const m = c.chat[mesId];
    if (!m?.swipes) return;
    const next = Math.min(m.swipes.length - 1, Math.max(0, (m.swipe_id ?? 0) + dir));
    if (next === m.swipe_id) return;
    m.swipe_id = next;
    m.mes = m.swipes[next];
    c.updateMessageBlock(mesId, m);
    updateBar(mesId);
    c.saveChat();
}

let rerolling = false;
async function rerollExtra(mesId) {
    if (rerolling) return;
    const c = ctx();
    const s = settings();
    const m = c.chat[mesId];
    if (!m?.extra?.intruder) return;
    rerolling = true;
    const bar = $(`#chat .mes[mesid="${mesId}"] .extra_bar`).addClass('extra_busy');
    try {
        const st = getState();
        const extra = st.extras.find(x => x.id === m.extra.intruder_id)
            ?? { id: m.extra.intruder_id, name: m.name, profile: m.extra.intruder_profile ?? '' };

        const history = c.chat.slice(Math.max(0, mesId - s.contextMessages), mesId);
        const text = await generateLine(extra, history);

        const now = new Date().toISOString();
        m.swipes ??= [m.mes];
        m.swipe_info ??= m.swipes.map(() => ({ send_date: now, gen_started: null, gen_finished: null, extra: {} }));
        m.swipes.push(text);
        m.swipe_info.push({ send_date: now, gen_started: null, gen_finished: null, extra: { gen_id: Date.now() } });
        m.swipe_id = m.swipes.length - 1;
        m.mes = text;
        c.updateMessageBlock(mesId, m);
        updateBar(mesId);
        await c.saveChat();

        const tail = c.chat.slice(mesId + 1);
        const lastTail = tail[tail.length - 1];
        const canRegen = s.rerollRegenerates
            && lastTail && !lastTail.is_user && !lastTail.is_system && !lastTail.extra?.intruder
            && tail.slice(0, -1).every(x => x.extra?.intruder);
        if (canRegen) {
            await c.deleteMessage(c.chat.length - 1);
            await c.generate('normal');
        } else if (tail.length) {
            toastr.info('Later messages exist, so only this extra\'s line was rerolled.', 'Extra Intrusion');
        }
    } catch (err) {
        console.warn(`[${MODULE}] reroll failed`, err);
        toastr.error('Reroll failed', 'Extra Intrusion');
    } finally {
        rerolling = false;
        bar.removeClass('extra_busy');
        updateBar(mesId);
    }
}

function bindChatEvents() {
    $(document).on('click', '#chat .extra_bar .extra_prev', function () {
        goSwipe(Number($(this).closest('.mes').attr('mesid')), -1);
    });
    $(document).on('click', '#chat .extra_bar .extra_next', function () {
        goSwipe(Number($(this).closest('.mes').attr('mesid')), +1);
    });
    $(document).on('click', '#chat .extra_bar .extra_reroll', function () {
        rerollExtra(Number($(this).closest('.mes').attr('mesid')));
    });

    const chatEl = document.getElementById('chat');
    if (chatEl) {
        new MutationObserver(() => decorateMessages()).observe(chatEl, { childList: true, subtree: false });
    }
}

function renderActiveList() {
    const extras = getState().extras;
    const text = extras.length ? extras.map(m => m.name).join(', ') : '(none)';
    $('#extra_active_list').text(text);
}

function buildSettingsUi() {
    const s = settings();
    const html = `
    <div class="extra_settings">
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>Extra Intrusion</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <label class="checkbox_label"><input type="checkbox" id="extra_enabled"><span>Enabled</span></label>
                <label class="checkbox_label"><input type="checkbox" id="extra_reroll_regen"><span>When rerolling an extra, delete and regenerate the character reply that follows</span></label>
                <label class="checkbox_label"><input type="checkbox" id="extra_suppress"><span>Tell the character not to write the extras' lines or actions</span></label>
                <label for="extra_max_per_turn">Maximum extras speaking per turn</label>
                <input type="number" id="extra_max_per_turn" class="text_pole" min="1" max="4" step="1">
                <label for="extra_context">Number of recent messages used for detection and generation</label>
                <input type="number" id="extra_context" class="text_pole" min="2" max="40" step="1">
                <label for="extra_custom_instruction">Additional instructions for generating extras (optional)</label>
                <textarea id="extra_custom_instruction" class="text_pole textarea_compact" rows="3"></textarea>
                <div>Active extras in this chat: <span id="extra_active_list">(none)</span></div>
                <input type="button" id="extra_clear" class="menu_button" value="Clear active extras">
            </div>
        </div>
    </div>`;
    $('#extensions_settings2').append(html);

    $('#extra_enabled').prop('checked', s.enabled).on('input', function () {
        s.enabled = !!$(this).prop('checked');
        ctx().saveSettingsDebounced();
        updateSuppression();
    });
    $('#extra_reroll_regen').prop('checked', s.rerollRegenerates).on('input', function () {
        s.rerollRegenerates = !!$(this).prop('checked');
        ctx().saveSettingsDebounced();
    });
    $('#extra_suppress').prop('checked', s.suppressInChar).on('input', function () {
        s.suppressInChar = !!$(this).prop('checked');
        ctx().saveSettingsDebounced();
        updateSuppression();
    });
    $('#extra_max_per_turn').val(s.maxPerTurn).on('input', function () {
        s.maxPerTurn = Math.min(4, Math.max(1, Number($(this).val()) || 1));
        ctx().saveSettingsDebounced();
    });
    $('#extra_context').val(s.contextMessages).on('input', function () {
        s.contextMessages = Math.min(40, Math.max(2, Number($(this).val()) || 10));
        ctx().saveSettingsDebounced();
    });
    $('#extra_custom_instruction').val(s.extraInstruction).on('input', function () {
        s.extraInstruction = String($(this).val());
        ctx().saveSettingsDebounced();
    });
    $('#extra_clear').on('click', function () {
        getState().extras = [];
        saveState();
        updateSuppression();
        renderActiveList();
    });
}

function init() {
    const c = ctx();
    settings();
    buildSettingsUi();
    bindChatEvents();
    c.eventSource.on(c.eventTypes.GENERATION_AFTER_COMMANDS, onGenerationAfterCommands);
    c.eventSource.on(c.eventTypes.CHARACTER_MESSAGE_RENDERED, onCharacterMessageRendered);
    const refresh = () => {
        updateSuppression();
        renderActiveList();
        decorateMessages();
    };
    c.eventSource.on(c.eventTypes.CHAT_CHANGED, refresh);
    c.eventSource.on(c.eventTypes.MORE_MESSAGES_LOADED, decorateMessages);
    refresh();
}

jQuery(() => {
    try {
        init();
    } catch (err) {
        console.error(`[${MODULE}] init failed`, err);
    }
});
