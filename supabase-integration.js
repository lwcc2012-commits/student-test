(() => {
  'use strict';

  const SUPABASE_URL = 'https://qeqggvtihcynbsehmbnp.supabase.co';
  const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_t2TQg-jJS8jcNBSi3Doj0w_Q0hMzjjN';
  const STATE_TABLE = 'manabi_cloud_state';
  const STORAGE_BUCKET = 'student-attachments';
  const SIGNUP_REDIRECT_URL = 'https://lwcc2012-commits.github.io/student-test/';
  const REMEMBER_LOGIN_KEY = 'manabi_remember_login';

  let client = null;
  let app = null;
  let signedInUser = null;
  let ready = false;
  let loadingUserId = null;
  let syncTimer = null;
  let syncPromise = null;
  let syncAgain = false;
  let lastSyncedState = null;
  let authSubscription = null;
  let rememberLoginEnabled = false;

  const clone = value => JSON.parse(JSON.stringify(value));
  const normalizeState = state => {
    const source = state && typeof state === 'object' ? state : {};
    return {
      version: 1,
      profiles: Array.isArray(source.profiles) ? source.profiles : [],
      deletedProfiles: Array.isArray(source.deletedProfiles) ? source.deletedProfiles : [],
      examples: source.examples && typeof source.examples === 'object' ? source.examples : {},
      sheets: source.sheets && typeof source.sheets === 'object' ? source.sheets : {},
      activities: source.activities && typeof source.activities === 'object' ? source.activities : {},
      autosave: source.autosave && typeof source.autosave === 'object' ? source.autosave : {}
    };
  };

  function itemKey(item) {
    if (item && item.id != null) return String(item.id);
    if (item && item.at) return `${item.at}|${item.action || ''}|${item.detail || ''}`;
    return JSON.stringify(item);
  }

  function itemTime(item) {
    return String(item?.updatedAt || item?.createdAt || item?.savedAt || item?.at || item?.date || '');
  }

  function mergeLists(localList, remoteList) {
    const merged = new Map();
    for (const item of Array.isArray(localList) ? localList : []) merged.set(itemKey(item), item);
    for (const item of Array.isArray(remoteList) ? remoteList : []) {
      const key = itemKey(item);
      const current = merged.get(key);
      if (!current || itemTime(item) > itemTime(current)) merged.set(key, item);
    }
    return [...merged.values()];
  }

  function sameValue(a, b) {
    return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  }

  function mergeListsThreeWay(baseList, localList, remoteList) {
    const base = new Map((Array.isArray(baseList) ? baseList : []).map(item => [itemKey(item), item]));
    const local = new Map((Array.isArray(localList) ? localList : []).map(item => [itemKey(item), item]));
    const remote = new Map((Array.isArray(remoteList) ? remoteList : []).map(item => [itemKey(item), item]));
    const merged = [];
    const keys = new Set([...base.keys(), ...local.keys(), ...remote.keys()]);
    for (const key of keys) {
      const b = base.get(key);
      const l = local.get(key);
      const r = remote.get(key);
      const localChanged = !sameValue(l, b);
      const remoteChanged = !sameValue(r, b);
      let chosen;
      if (!localChanged) chosen = r;
      else if (!remoteChanged) chosen = l;
      else if (l == null) chosen = r;
      else if (r == null) chosen = l;
      else chosen = itemTime(l) >= itemTime(r) ? l : r;
      if (chosen != null) merged.push(chosen);
    }
    return merged;
  }

  function normalizedProfileName(value) {
    return String(value || '').trim().toLocaleLowerCase('ja-JP');
  }

  function mergeProfiles(localProfiles, remoteProfiles) {
    const profiles = Array.isArray(remoteProfiles) ? [...remoteProfiles] : [];
    const localIdMap = {};
    for (const localProfile of Array.isArray(localProfiles) ? localProfiles : []) {
      const match = profiles.find(profile => profile.id === localProfile.id)
        || profiles.find(profile => normalizedProfileName(profile.name) === normalizedProfileName(localProfile.name));
      if (match) localIdMap[localProfile.id] = match.id;
      else {
        profiles.push(localProfile);
        localIdMap[localProfile.id] = localProfile.id;
      }
    }
    return {profiles, localIdMap};
  }

  function mapLocalBuckets(localBuckets, idMap) {
    const result = {};
    for (const [localId, value] of Object.entries(localBuckets || {})) {
      const targetId = idMap[localId] || localId;
      result[targetId] = Array.isArray(value) ? [...(result[targetId] || []), ...value] : value;
    }
    return result;
  }

  function mergeProfilesThreeWay(baseProfiles, localProfiles, remoteProfiles) {
    const base = new Map((Array.isArray(baseProfiles) ? baseProfiles : []).map(profile => [String(profile.id), profile]));
    const local = new Map((Array.isArray(localProfiles) ? localProfiles : []).map(profile => [String(profile.id), profile]));
    const remote = new Map((Array.isArray(remoteProfiles) ? remoteProfiles : []).map(profile => [String(profile.id), profile]));
    const merged = [];
    const ids = new Set([...base.keys(), ...local.keys(), ...remote.keys()]);
    for (const id of ids) {
      const before = base.get(id), left = local.get(id), right = remote.get(id);
      const localChanged = !sameValue(left, before), remoteChanged = !sameValue(right, before);
      let chosen;
      if (!localChanged) chosen = right;
      else if (!remoteChanged) chosen = left;
      else if (left == null || right == null) chosen = null;
      else chosen = left;
      if (chosen != null) merged.push(chosen);
    }
    return merged;
  }

  function mergeDeletedProfiles(...groups) {
    return [...new Set(groups.flat().map(value => String(value && typeof value === 'object' ? value.id : value || '')).filter(Boolean))];
  }

  function withoutDeletedProfiles(profiles, deletedProfiles) {
    const deleted = new Set(deletedProfiles.map(String));
    return profiles.filter(profile => !deleted.has(String(profile.id)));
  }

  function mergeStatesWithoutBase(localValue, remoteValue) {
    const local = normalizeState(localValue);
    const remote = normalizeState(remoteValue);
    const mergedProfiles = mergeProfiles(local.profiles, remote.profiles);
    const deletedProfiles = mergeDeletedProfiles(remote.deletedProfiles, local.deletedProfiles.map(id => mergedProfiles.localIdMap[String(id)] || id));
    const profiles = withoutDeletedProfiles(mergedProfiles.profiles, deletedProfiles);
    const profileIds = new Set(profiles.map(profile => String(profile.id)));
    const localExamples = mapLocalBuckets(local.examples, mergedProfiles.localIdMap);
    const localSheets = mapLocalBuckets(local.sheets, mergedProfiles.localIdMap);
    const localActivities = mapLocalBuckets(local.activities, mergedProfiles.localIdMap);
    const localAutosave = mapLocalBuckets(local.autosave, mergedProfiles.localIdMap);
    const result = {version: 1, profiles, deletedProfiles, examples: {}, sheets: {}, activities: {}, autosave: {}};
    const ids = new Set([
      ...Object.keys(localExamples), ...Object.keys(remote.examples),
      ...Object.keys(localSheets), ...Object.keys(remote.sheets),
      ...Object.keys(localActivities), ...Object.keys(remote.activities),
      ...Object.keys(localAutosave), ...Object.keys(remote.autosave)
    ].filter(id => profileIds.has(String(id))));
    for (const id of ids) {
      result.examples[id] = mergeLists(localExamples[id], remote.examples[id]);
      result.sheets[id] = mergeLists(localSheets[id], remote.sheets[id]);
      result.activities[id] = mergeLists(localActivities[id], remote.activities[id]);
      const localDraft = localAutosave[id];
      const remoteDraft = remote.autosave[id];
      result.autosave[id] = !localDraft ? remoteDraft : !remoteDraft ? localDraft
        : String(localDraft.savedAt || '') > String(remoteDraft.savedAt || '') ? localDraft : remoteDraft;
    }
    return result;
  }

  function mergeStatesThreeWay(baseValue, localValue, remoteValue) {
    const base = normalizeState(baseValue);
    const local = normalizeState(localValue);
    const remote = normalizeState(remoteValue);
    const deletedProfiles = mergeDeletedProfiles(base.deletedProfiles, local.deletedProfiles, remote.deletedProfiles);
    const profiles = withoutDeletedProfiles(mergeProfilesThreeWay(base.profiles, local.profiles, remote.profiles), deletedProfiles);
    const profileIds = new Set(profiles.map(profile => String(profile.id)));
    const result = {version: 1, profiles, deletedProfiles, examples: {}, sheets: {}, activities: {}, autosave: {}};
    const ids = new Set([
      ...Object.keys(base.examples), ...Object.keys(local.examples), ...Object.keys(remote.examples),
      ...Object.keys(base.sheets), ...Object.keys(local.sheets), ...Object.keys(remote.sheets),
      ...Object.keys(base.activities), ...Object.keys(local.activities), ...Object.keys(remote.activities),
      ...Object.keys(base.autosave), ...Object.keys(local.autosave), ...Object.keys(remote.autosave)
    ].filter(id => profileIds.has(String(id))));
    for (const id of ids) {
      result.examples[id] = mergeListsThreeWay(base.examples[id], local.examples[id], remote.examples[id]);
      result.sheets[id] = mergeListsThreeWay(base.sheets[id], local.sheets[id], remote.sheets[id]);
      result.activities[id] = mergeLists(local.activities[id], remote.activities[id]);
      const localDraft = local.autosave[id];
      const remoteDraft = remote.autosave[id];
      if (!localDraft) result.autosave[id] = remoteDraft;
      else if (!remoteDraft) result.autosave[id] = localDraft;
      else result.autosave[id] = String(localDraft.savedAt || '') > String(remoteDraft.savedAt || '') ? localDraft : remoteDraft;
    }
    return result;
  }
  function randomPart() {
    return window.crypto?.randomUUID ? window.crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
  }

  function safePathPart(value) {
    return String(value || 'item').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'item';
  }

  function fileExtension(file) {
    const namedExtension = /\.([a-z0-9]{1,8})$/i.exec(file.name || '');
    if (namedExtension) return `.${namedExtension[1].toLowerCase()}`;
    if (file.type === 'application/pdf') return '.pdf';
    if (file.type === 'image/png') return '.png';
    if (file.type === 'image/webp') return '.webp';
    return '.jpg';
  }

  async function uploadMediaObject(file, ownerId, profileId, itemId) {
    if (file.storagePath) {
      const {data} = client.storage.from(STORAGE_BUCKET).getPublicUrl(file.storagePath);
      file.storageBucket = STORAGE_BUCKET;
      file.data = data.publicUrl;
      return null;
    }
    if (typeof file.data !== 'string' || !file.data.startsWith('data:')) return null;

    const response = await fetch(file.data);
    const blob = await response.blob();
    const path = `${safePathPart(ownerId)}/${safePathPart(profileId)}/${safePathPart(itemId)}/${randomPart()}${fileExtension(file)}`;
    const {error} = await client.storage.from(STORAGE_BUCKET).upload(path, blob, {
      cacheControl: '3600',
      contentType: file.type || blob.type || 'application/octet-stream',
      upsert: false
    });
    if (error) return error;

    const {data} = client.storage.from(STORAGE_BUCKET).getPublicUrl(path);
    file.storagePath = path;
    file.storageBucket = STORAGE_BUCKET;
    file.data = data.publicUrl;
    return null;
  }

  async function moveInlineMediaToStorage(state, ownerId) {
    const warnings = [];
    const groups = ['diagramImages', 'attachments'];
    for (const [profileId, examples] of Object.entries(state.examples || {})) {
      for (const example of Array.isArray(examples) ? examples : []) {
        for (const group of groups) {
          for (const file of Array.isArray(example[group]) ? example[group] : []) {
            const error = await uploadMediaObject(file, ownerId, profileId, example.id || 'example');
            if (error) warnings.push({name: file.name || '添付ファイル', message: error.message || String(error)});
          }
        }
      }
    }
    for (const [profileId, draft] of Object.entries(state.autosave || {})) {
      const form = draft?.form;
      if (!form) continue;
      for (const group of groups) {
        for (const file of Array.isArray(form[group]) ? form[group] : []) {
          const error = await uploadMediaObject(file, ownerId, profileId, form.editId || 'draft');
          if (error) warnings.push({name: file.name || '添付ファイル', message: error.message || String(error)});
        }
      }
    }
    return warnings;
  }

  async function uploadFormMedia(profileId, itemId, diagramImages, attachments) {
    const failures = [];
    for (const file of [...(diagramImages || []), ...(attachments || [])]) {
      try {
        const error = await uploadMediaObject(file, signedInUser?.id, profileId, itemId);
        if (error) failures.push({name: file.name || '添付ファイル', message: error.message || String(error)});
      } catch (error) {
        failures.push({name: file.name || '添付ファイル', message: error?.message || String(error)});
      }
    }
    return failures;
  }

  function describeCloudError(error) {
    const message = String(error?.message || error || '不明なエラー');
    if (/manabi_cloud_state|schema cache|relation .* does not exist|could not find the table/i.test(message)) {
      return 'データテーブル manabi_cloud_state に接続できません。テーブル作成SQLとRLS設定を確認してください。';
    }
    if (/row-level security|violates row-level security|403/i.test(message)) {
      return 'SupabaseのRLSポリシーが不足しています。データテーブルとStorageのポリシーを確認してください。';
    }
    if (/student-attachments|bucket|storage/i.test(message)) {
      return '画像・PDFのStorage保存に失敗しました。student-attachmentsのINSERTポリシーを確認してください。';
    }
    if (/invalid login credentials/i.test(message)) return 'メールアドレスまたはパスワードを確認してください。';
    if (/email not confirmed/i.test(message)) return '確認メールのリンクを開いてからログインしてください。';
    return message;
  }

  function setAuthState(details) {
    if (!app) return;
    app.setAuthState(details || {});
  }

  function setSyncStatus(message, isError = false) {
    if (app) app.setCloudStatus(message, isError);
  }

  async function readRemoteState(ownerId) {
    const {data, error} = await client
      .from(STATE_TABLE)
      .select('state, updated_at')
      .eq('owner_id', ownerId)
      .maybeSingle();
    if (error) throw error;
    return data;
  }

  async function writeRemoteState(ownerId, state) {
    const {error} = await client.from(STATE_TABLE).upsert({
      owner_id: ownerId,
      state,
      updated_at: new Date().toISOString()
    }, {onConflict: 'owner_id'});
    if (error) throw error;
  }

  function showReadyStatus(user, warnings = []) {
    ready = true;
    const message = warnings.length
      ? `ログイン中 ${user.email} · 添付の一部をStorageへ送れませんでした。ポリシーを確認してください`
      : `クラウド同期済み · ${user.email}`;
    setAuthState({configured: true, email: user.email, ready: true, message, storageWarning: warnings.length > 0});
    setSyncStatus(message, warnings.length > 0);
  }

  async function handleSession(session) {
    const nextUser = session?.user || null;
    if (!nextUser) {
      if (signedInUser || ready) setAuthState({configured: true, email: '', ready: false, message: 'ログアウトしました。'});
      signedInUser = null;
      ready = false;
      loadingUserId = null;
      lastSyncedState = null;
      return;
    }
    if (ready && signedInUser?.id === nextUser.id) return;
    if (loadingUserId === nextUser.id) return;

    signedInUser = nextUser;
    ready = false;
    loadingUserId = nextUser.id;
    setAuthState({configured: true, email: nextUser.email, loading: true, message: 'Supabaseからデータを読み込んでいます。'});

    try {
      const row = await readRemoteState(nextUser.id);
      const localState = normalizeState(app.captureLocalState());
      let state;
      if (row?.state) {
        state = app.hasLocalDataAtStartup()
          ? mergeStatesWithoutBase(localState, row.state)
          : normalizeState(row.state);
      } else {
        state = localState;
      }

      const warnings = await moveInlineMediaToStorage(state, nextUser.id);
      app.applyCloudState(state);
      await writeRemoteState(nextUser.id, state);
      lastSyncedState = clone(state);
      showReadyStatus(nextUser, warnings);
    } catch (error) {
      ready = false;
      const message = describeCloudError(error);
      setAuthState({configured: true, email: nextUser.email, ready: false, message, error: true});
      setSyncStatus(message, true);
    } finally {
      loadingUserId = null;
    }
  }

  async function syncNow() {
    if (!client || !signedInUser || !ready) return false;
    if (syncPromise) {
      syncAgain = true;
      return syncPromise;
    }
    syncPromise = (async () => {
      do {
        syncAgain = false;
        const userAtStart = signedInUser;
        const localState = normalizeState(app.captureLocalState());
        try {
          const row = await readRemoteState(userAtStart.id);
          const state = row?.state && lastSyncedState
            ? mergeStatesThreeWay(lastSyncedState, localState, row.state)
            : row?.state
              ? mergeStatesWithoutBase(localState, row.state)
              : localState;
          const warnings = await moveInlineMediaToStorage(state, userAtStart.id);
          await writeRemoteState(userAtStart.id, state);
          if (signedInUser?.id !== userAtStart.id) return false;
          app.applyCloudState(state);
          lastSyncedState = clone(state);
          showReadyStatus(userAtStart, warnings);
        } catch (error) {
          const message = describeCloudError(error);
          setSyncStatus(`クラウド同期に失敗しました。${message}`, true);
          if (/manabi_cloud_state|schema cache|relation .* does not exist|could not find the table/i.test(String(error?.message || error))) {
            ready = false;
            setAuthState({configured: true, email: userAtStart.email, ready: false, message, error: true});
          }
          return false;
        }
      } while (syncAgain);
      return true;
    })();
    try {
      return await syncPromise;
    } finally {
      syncPromise = null;
    }
  }

  function scheduleSync() {
    if (!ready || !signedInUser) return;
    clearTimeout(syncTimer);
    setSyncStatus('クラウドへ自動同期中…');
    syncTimer = setTimeout(() => { void syncNow(); }, 1200);
  }

  async function flush() {
    clearTimeout(syncTimer);
    if (!ready || !signedInUser) return false;
    return syncNow();
  }

  async function signIn() {
    if (!client) return setAuthState({configured: false, message: 'Supabaseライブラリを読み込めません。インターネット接続を確認してください。'});
    const email = document.getElementById('cloudEmail')?.value.trim();
    const password = document.getElementById('cloudPassword')?.value;
    if (!email || !password) return setAuthState({configured: true, message: 'メールアドレスとパスワードを入力してください。'});
    setAuthState({configured: true, loading: true, message: 'ログインしています。'});
    const {data, error} = await client.auth.signInWithPassword({email, password});
    if (error) return setAuthState({configured: true, message: describeCloudError(error), error: true});
    const passwordField = document.getElementById('cloudPassword');
    if (passwordField) passwordField.value = '';
    await handleSession(data.session);
  }

  async function signUp() {
    if (!client) return setAuthState({configured: false, message: 'Supabaseライブラリを読み込めません。インターネット接続を確認してください。'});
    const email = document.getElementById('cloudEmail')?.value.trim();
    const password = document.getElementById('cloudPassword')?.value;
    if (!email || !password) return setAuthState({configured: true, message: 'メールアドレスとパスワードを入力してください。'});
    if (password.length < 6) return setAuthState({configured: true, message: 'パスワードは6文字以上で入力してください。'});
    setAuthState({configured: true, loading: true, message: 'アカウントを作成しています。'});
    const {data, error} = await client.auth.signUp({
      email,
      password,
      options: {emailRedirectTo: SIGNUP_REDIRECT_URL}
    });
    if (error) return setAuthState({configured: true, message: describeCloudError(error), error: true});
    const passwordField = document.getElementById('cloudPassword');
    if (passwordField) passwordField.value = '';
    if (data.session) await handleSession(data.session);
    else setAuthState({configured: true, message: '確認メールを送信しました。メール内のリンクを開いてからログインしてください。'});
  }

  async function signOut() {
    if (!client) return;
    if (ready) await flush();
    const {error} = await client.auth.signOut();
    if (error) setAuthState({configured: true, email: signedInUser?.email || '', message: describeCloudError(error), error: true});
    else {
      signedInUser = null;
      ready = false;
      lastSyncedState = null;
      setAuthState({configured: true, message: 'ログアウトしました。'});
    }
  }

  function configureAuthClient(remember) {
    authSubscription?.unsubscribe();
    client = window.supabase.createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
      auth: {persistSession: !!remember, autoRefreshToken: true, detectSessionInUrl: true}
    });
    const {data} = client.auth.onAuthStateChange((_event, session) => {
      setTimeout(() => { void handleSession(session); }, 0);
    });
    authSubscription = data?.subscription || null;
  }

  function setRememberLogin(remember) {
    if (signedInUser || ready || loadingUserId) return;
    rememberLoginEnabled = !!remember;
    try { localStorage.setItem(REMEMBER_LOGIN_KEY, rememberLoginEnabled ? 'true' : 'false'); }
    catch (error) {
      rememberLoginEnabled = false;
      const checkbox = document.getElementById('rememberLogin');
      if (checkbox) checkbox.checked = false;
      configureAuthClient(false);
      return setAuthState({configured: true, message: 'このブラウザーでは記憶設定を保存できません。ログイン状態は次回に引き継がれません。', error: true});
    }
    configureAuthClient(rememberLoginEnabled);
    setAuthState({configured: true, message: rememberLoginEnabled ? 'ログイン状態を記憶します。' : '今回はログイン状態を記憶しません。'});
  }
  async function init(appBridge) {
    app = appBridge;
    if (!window.supabase?.createClient) {
      setAuthState({configured: false, message: 'Supabaseライブラリを読み込めません。ローカル保存で動作します。'});
      return;
    }
    try { rememberLoginEnabled = localStorage.getItem(REMEMBER_LOGIN_KEY) === 'true'; }
    catch { rememberLoginEnabled = false; }
    const rememberControl = document.getElementById('rememberLogin');
    if (rememberControl) rememberControl.checked = rememberLoginEnabled;
    configureAuthClient(rememberLoginEnabled);
    const {data, error} = await client.auth.getSession();
    if (error) {
      setAuthState({configured: true, message: describeCloudError(error), error: true});
      return;
    }
    await handleSession(data.session);
    if (!data.session) setAuthState({configured: true, message: '同じSupabaseアカウントでログインすると、端末間でデータを共有できます。'});
  }

  window.ManabiCloud = {
    init,
    signIn,
    signUp,
    signOut,
    setRememberLogin,
    flush,
    scheduleSync,
    uploadFormMedia,
    isConfigured: () => !!client,
    isReady: () => ready,
    getUser: () => signedInUser
  };
})();
