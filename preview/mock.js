// Offline preview: a small fake Jellyfin server (with Jellyseerr, Transmission, Nyaa search, and games), sample titles, and
// generated artwork, so the UI can be tried without a server. Load before core.js.
// Not part of the installed app.

(() => {
  const TICK = 1e7;
  // A localStorage switch for the browser tests (mock:...), or null.
  const mockFlag = k => { try { return localStorage.getItem(k); } catch { return null; } };
  // No service worker (saved.js registers sw.js) unless localStorage mock:sw is set: the browser
  // tests set it where they check it, and the demo never does.
  if (navigator.serviceWorker && !mockFlag('mock:sw')) {
    try { Object.defineProperty(navigator.serviceWorker, 'register', { value: () => Promise.resolve(null), configurable: true }); } catch {}
  }
  const C = [['#3b6b2a', '#16210f'], ['#b5541a', '#2a120a'], ['#1a6fa0', '#0c1d2b'], ['#a2850f', '#2a2108'],
             ['#6a4fb0', '#1a1430'], ['#8a4a5a', '#24121a'], ['#2a8a86', '#0b2524'], ['#9a2a2a', '#200808']];

  // ---------- Sample library ----------

  const people = [
    ['p1', 'Mara Kessler', 1984], ['p2', 'Jonah Vale', 1977], ['p3', 'Ines Okafor', 1990], ['p4', 'Tomas Reyes', 1969],
    ['p5', 'Lena Brandt', 1981], ['p6', 'Priya Raman', 1993], ['p7', 'Oskar Lindqvist', 1958], ['p8', 'Hana Mori', 1972],
  ].map(([Id, Name, born], k) => ({ Id, Name, Type: 'Person', c: k % 8, PremiereDate: `${born}-03-14T00:00:00Z`,
    ProductionLocations: ['Gdansk, Poland'], Overview: `${Name} works across film and television, often in quiet, unsettling dramas.` }));
  const cast = n => [
    { ...people[n % 6], Type: 'Actor', Role: 'Elster' }, { ...people[(n + 1) % 6], Type: 'Actor', Role: 'Ariane' },
    { ...people[(n + 2) % 6], Type: 'Actor', Role: 'The Director' }, { ...people[6], Type: 'Director' }, { ...people[7], Type: 'Writer' },
  ];

  const MOVIES = [
    ['The Long Night', 2024, 'Drama,Sci-Fi', 7.4], ['Glasshouse', 2023, 'Thriller', 6.8], ['Northbound', 2021, 'Adventure', 7.1],
    ['Paper Moons', 2019, 'Romance,Drama', 6.2], ['Salt and Smoke', 2022, 'Drama', 7.8], ['Last Ferry', 2025, 'Mystery,Thriller', 6.9],
    ['Cold Orbit', 2020, 'Sci-Fi', 8.1], ['Red Static', 2018, 'Horror,Sci-Fi', 7.3], ['Signal Lost', 2016, 'Sci-Fi,Thriller', 7.7],
    ['The Lighthouse Keeper', 2012, 'Drama,Mystery', 7.9], ['Static Bloom', 2009, 'Horror', 5.9], ['Dead Air', 1998, 'Horror,Thriller', 6.4],
    ['Beneath the Ice', 1982, 'Horror,Sci-Fi', 8.4], ['Lantern Season', 2014, 'Drama', 6.6], ['Night Shift', 1987, 'Comedy', 6.1],
    ['Iron Harbor', 1979, 'Action,Adventure', 7.0], ['Quiet Machines', 2017, 'Sci-Fi,Drama', 7.6], ['The Silver Coast', 2005, 'Romance', 5.8],
    ['Echo Chamber', 2011, 'Thriller', 6.7], ['Wolf Hours', 1994, 'Horror,Mystery', 7.2], ['Ashfall', 2001, 'Action,Sci-Fi', 6.0],
    ['Hollow Tide', 2015, 'Mystery', 7.5], ['Sunless Garden', 1991, 'Drama,Fantasy', 8.0], ['Copper Sky', 2008, 'Western', 6.5],
    ['The Ninth Station', 1985, 'Sci-Fi,Mystery', 8.6], ['Blue Hour', 2013, 'Romance,Drama', 6.9], ['Stellar Drift', 2022, 'Sci-Fi,Adventure', 7.0],
    ['Midnight Express Line', 1999, 'Thriller,Action', 6.3], ['Grey Matter', 2010, 'Sci-Fi,Horror', 6.8], ['Winter Light', 1975, 'Drama', 8.2],
  ];
  // Filler titles, so the library is longer than one page and infinite scroll has work to do.
  const ADJ = ['Pale', 'Hidden', 'Broken', 'Silent', 'Burning', 'Frozen', 'Distant', 'Hollow'];
  const NOUN = ['Frequency', 'Corridor', 'Meridian', 'Reservoir', 'Archive'];
  ADJ.forEach((a, x) => NOUN.forEach((n, y) => MOVIES.push([`${a} ${n}`, 1970 + (x * 7 + y * 5) % 55, ['Drama', 'Thriller', 'Sci-Fi', 'Mystery', 'Horror'][(x + y) % 5], 5 + ((x * 3 + y) % 30) / 10])));
  const items = {};
  MOVIES.forEach(([Name, ProductionYear, g, CommunityRating], k) => {
    const Id = `m${k + 1}`;
    items[Id] = {
      Id, Name, Type: 'Movie', ProductionYear, CommunityRating, Genres: g.split(','), c: k % 8,
      OfficialRating: ['PG-13', 'R', 'PG'][k % 3], RunTimeTicks: (88 + (k * 7) % 50) * 60 * TICK,
      DateCreated: new Date(Date.UTC(2026, 9, 27) - k * 86400e3 * 3).toISOString(),
      Overview: 'A signal from a dead station draws one crew back into the dark.',
      Taglines: k % 2 ? [] : ['Some doors are better left sealed'],
      People: cast(k),
      UserData: { Played: k % 5 === 3, IsFavorite: k % 7 === 2, PlaybackPositionTicks: 0, PlayedPercentage: 0 },
      MediaSources: [{ Id, Container: k % 2 ? 'mp4' : 'mkv', MediaStreams: [] }],
    };
  });
  // The first movie is half watched, with two versions: a 4K HDR remux (MKV, two audio tracks,
  // two text subtitles and one picture subtitle) and a 1080p web file (MP4).
  Object.assign(items.m1.UserData, { PlaybackPositionTicks: 1, PlayedPercentage: 42 });
  items.m1.Chapters = [{ Name: 'Opening', StartPositionTicks: 0 }, { Name: 'The Signal', StartPositionTicks: 300 * TICK },
    { Name: 'Dead Station', StartPositionTicks: 1500 * TICK }];
  items.m1.MediaSources = [
    { Id: 'm1a', Name: '4K HDR · Remux', Container: 'mkv', Bitrate: 78e6, DefaultAudioStreamIndex: 1, MediaStreams: [
      { Index: 0, Type: 'Video', Codec: 'hevc', Width: 3840, Height: 2160, VideoRangeType: 'HDR10' },
      { Index: 1, Type: 'Audio', Codec: 'ac3', Language: 'eng', Channels: 6, DisplayTitle: 'English - AC3 - 5.1 - Default', IsDefault: true },
      { Index: 2, Type: 'Audio', Codec: 'aac', Language: 'ger', Channels: 2, DisplayTitle: 'German - AAC - Stereo' },
      { Index: 3, Type: 'Subtitle', Codec: 'subrip', Language: 'eng', DisplayTitle: 'English - SUBRIP', IsTextSubtitleStream: true },
      { Index: 4, Type: 'Subtitle', Codec: 'subrip', Language: 'ger', DisplayTitle: 'German - SUBRIP', IsTextSubtitleStream: true },
      { Index: 5, Type: 'Subtitle', Codec: 'pgssub', Language: 'eng', DisplayTitle: 'English - PGS', IsTextSubtitleStream: false },
    ] },
    { Id: 'm1b', Name: '1080p · Web', Container: 'mp4', Bitrate: 9e6, DefaultAudioStreamIndex: 1, MediaStreams: [
      { Index: 0, Type: 'Video', Codec: 'h264', Width: 1920, Height: 1080 },
      { Index: 1, Type: 'Audio', Codec: 'aac', Language: 'eng', Channels: 2, DisplayTitle: 'English - AAC - Stereo', IsDefault: true },
      { Index: 2, Type: 'Subtitle', Codec: 'srt', Language: 'eng', DisplayTitle: 'English', IsTextSubtitleStream: true },
    ] },
  ];

  // Sources the way Jellyfin describes them: sizes, bitrate, and whether the browser can play the file as it is.
  const withDefaults = (src, i) => {
    const streams = src.MediaStreams?.length ? src.MediaStreams : [
      { Index: 0, Type: 'Video', Codec: 'h264', Width: 1920, Height: 1080 },
      { Index: 1, Type: 'Audio', Codec: 'aac', Language: 'eng', Channels: 2, DisplayTitle: 'English - AAC - Stereo', IsDefault: true },
    ];
    const audio = streams.find(x => x.Type === 'Audio');
    // The file's size, as a file of that bitrate and length would be (what Save to this device shows).
    const Size = Math.round(((src.Bitrate ?? 9e6) / 8) * ((i.RunTimeTicks || 0) / TICK));
    return { Bitrate: 9e6, SupportsDirectPlay: src.Container === 'mp4', Name: 'Main', Id: i.Id, Size, ...src, MediaStreams: streams,
      DefaultAudioStreamIndex: src.DefaultAudioStreamIndex ?? audio?.Index ?? null };
  };
  const sourcesOf = i => (i.MediaSources || []).map(s => withDefaults(s, i));
  let sessionSeq = 0;
  const downloaded = {};   // item id -> subtitle downloaded from a provider, shown as an extra external track

  const SHOWS = [['Harbor Lights', 2023, 'Drama,Mystery,Thriller', 'Continuing'], ['Undertow', 2022, 'Thriller', 'Ended'], ['Lowlight', 2024, 'Sci-Fi', 'Continuing']];
  SHOWS.forEach(([Name, ProductionYear, g, Status], k) => {
    const Id = `s${k + 1}`;
    items[Id] = { Id, Name, Type: 'Series', ProductionYear, Status, EndDate: Status === 'Ended' ? '2024-05-01T00:00:00Z' : undefined,
      CommunityRating: 7.9 - k * 0.4, Genres: g.split(','), c: [5, 2, 6][k], People: cast(k + 2),
      DateCreated: new Date(Date.UTC(2026, 9, 20) - k * 86400e3).toISOString(),
      Overview: 'A coastal town keeps its secrets, and a ferry schedule starts to unravel them.',
      UserData: { Played: false, IsFavorite: k === 0, UnplayedItemCount: 0 } };
  });
  items.s1.ProviderIds = { Tmdb: '9010' };   // Jellyseerr knows it, with season 3 still to request
  items.s3.ProviderIds = { AniList: '170001' };   // the anime: Find on Nyaa shows on its page
  const EP_NAMES = ['Low Tide', 'The Tide Turns', 'Fog Bell', 'Slack Water', 'Breakwater', 'Undercurrent'];
  const seasons = {};
  SHOWS.forEach((show, k) => {
    const sid = `s${k + 1}`;
    seasons[sid] = [1, 2].slice(0, k ? 1 : 2).map(n => ({ Id: `${sid}se${n}`, Name: `Season ${n}`, IndexNumber: n }));
    seasons[sid].forEach(season => {
      EP_NAMES.slice(0, season.IndexNumber === 1 ? 6 : 3).forEach((epName, e) => {
        const Id = `${season.Id}e${e + 1}`;
        items[Id] = { Id, Name: epName, Type: 'Episode', SeriesName: show[0], SeriesId: sid, SeasonId: season.Id,
          ParentIndexNumber: season.IndexNumber, IndexNumber: e + 1, c: (e + k) % 8, RunTimeTicks: 52 * 60 * TICK,
          PremiereDate: `2023-0${season.IndexNumber}-${String(3 + e * 7).padStart(2, '0')}T00:00:00Z`,
          Overview: 'The ferry schedule changes, and the family has to decide who stays on the island.',
          UserData: { Played: (sid === 's1' && season.IndexNumber === 1 && e < 1) || (sid === 's2' && e < 2), PlaybackPositionTicks: 0, PlayedPercentage: 0 },
          MediaSources: [{ Id, Container: 'mp4', MediaStreams: [
            { Index: 0, Type: 'Video' }, { Index: 1, Type: 'Audio', Language: 'eng', DisplayTitle: 'English - AAC - Stereo', IsDefault: true },
            { Index: 2, Type: 'Audio', Language: 'ger', DisplayTitle: 'German - AAC - Stereo' },
            { Index: 3, Type: 'Subtitle', Language: 'eng', DisplayTitle: 'English', IsDefault: true, IsTextSubtitleStream: true },
            { Index: 4, Type: 'Subtitle', Language: 'eng', DisplayTitle: 'English (SDH)', IsTextSubtitleStream: true, IsHearingImpaired: true },
            { Index: 5, Type: 'Subtitle', Codec: 'ass', Language: 'eng', DisplayTitle: 'English - Signs & Songs - ASS', IsTextSubtitleStream: true }],
            MediaAttachments: [] }] };
      });
    });
  });
  Object.assign(items.s1se1e2.UserData, { PlaybackPositionTicks: 1, PlayedPercentage: 18 });
  people.forEach(p => { items[p.Id] = p; });

  const episodesOf = sid => Object.values(items).filter(i => i.Type === 'Episode' && i.SeriesId === sid)
    .sort((a, b) => a.ParentIndexNumber - b.ParentIndexNumber || a.IndexNumber - b.IndexNumber);
  const unplayedCount = sid => episodesOf(sid).filter(e => !e.UserData.Played).length;
  const nextUpOf = sid => {
    const eps = episodesOf(sid);
    const last = eps.map(e => e.UserData.Played).lastIndexOf(true);
    return last >= 0 ? eps[last + 1] : null;
  };
  // Series unwatched counts, kept current as episodes are marked.
  const withCounts = i => (i.Type === 'Series' ? { ...i, UserData: { ...i.UserData, UnplayedItemCount: unplayedCount(i.Id) } } : i);

  const libs = { lm: { Id: 'lm', Name: 'Movies', CollectionType: 'movies' }, ls: { Id: 'ls', Name: 'Shows', CollectionType: 'tvshows' } };
  const inLib = (i, lib) => (lib === 'lm' ? i.Type === 'Movie' : lib === 'ls' ? i.Type !== 'Movie' && i.Type !== 'Person' : true);

  // ---------- Item queries ----------

  const SORT_KEYS = {
    SortName: i => i.Name.replace(/^(the|a|an) /i, '').toLowerCase(), Name: i => i.Name.toLowerCase(),
    DateCreated: i => i.DateCreated || '', ProductionYear: i => i.ProductionYear || 0, PremiereDate: i => i.PremiereDate || '',
    CommunityRating: i => i.CommunityRating || 0,
  };
  function query(p) {
    let list = Object.values(items);
    const types = p.get('IncludeItemTypes')?.split(',');
    if (types) list = list.filter(i => types.includes(i.Type));
    if (p.get('ParentId')) list = list.filter(i => inLib(i, p.get('ParentId')));
    const filters = (p.get('Filters') || '').split(',');
    if (filters.includes('IsUnplayed')) list = list.filter(i => !i.UserData?.Played && (i.Type !== 'Series' || unplayedCount(i.Id)));
    if (filters.includes('IsFavorite')) list = list.filter(i => i.UserData?.IsFavorite);
    if (p.get('Genres')) list = list.filter(i => (i.Genres || []).some(g => p.get('Genres').split('|').includes(g)));
    if (p.get('PersonIds')) list = list.filter(i => (i.People || []).some(x => x.Id === p.get('PersonIds')));
    if (p.get('searchTerm')) list = list.filter(i => i.Name.toLowerCase().includes(p.get('searchTerm').toLowerCase()));
    const sort = (p.get('SortBy') || 'SortName').split(',')[0];
    if (sort === 'Random') list.sort(() => Math.random() - 0.5);
    else {
      const key = SORT_KEYS[sort] || SORT_KEYS.SortName;
      const dir = p.get('SortOrder') === 'Descending' ? -1 : 1;
      list.sort((a, b) => (key(a) > key(b) ? dir : key(a) < key(b) ? -dir : 0));
    }
    const start = +(p.get('StartIndex') || 0);
    const limit = +(p.get('Limit') || 1e9);
    return { Items: list.slice(start, start + limit).map(withCounts), TotalRecordCount: list.length, StartIndex: start };
  }

  // ---------- Watch together (Jellyfin's SyncPlay) and Jellyfin's socket ----------
  // One pretend group already exists (Ines, paused in Paper Moons). The other people in a group are
  // always ready, so the group waits only for this browser. Jellyfin's clock runs syncplay.skew ms
  // ahead of the browser's, so the clock measurement shows. __mock.syncplay.others acts for the
  // other people (joins, leaves, pause, play, seek); .requests lists what the app asked for.
  const syncplay = {
    access: 'CreateAndJoinGroups',
    skew: 4000,
    lead: 400,          // how far ahead Jellyfin schedules a play, ms
    groups: [],
    mine: null,         // the group this browser is in
    requests: [],
    sockets: [],
    inbound: [],        // what the app sent over the socket
    seq: 0,
  };
  const spNow = () => Date.now() + syncplay.skew;
  const spIso = (ms = spNow()) => new Date(ms).toISOString().replace('Z', '0000Z');   // Jellyfin's 7 decimals
  const spId = () => `${(++syncplay.seq).toString(16).padStart(8, '0')}5ca1ab1e5ca1ab1e5ca1ab1e`.slice(0, 32);
  const spGroupInfo = g => ({ GroupId: g.GroupId, GroupName: g.GroupName, State: g.State, Participants: [...g.Participants], LastUpdatedAt: spIso() });
  const spPosAt = g => g.pos + (g.playing ? (spNow() - g.since) / 1000 : 0);
  const spDeliver = msg => syncplay.sockets.forEach(s => s.deliver({ MessageId: spId(), ...msg }));
  const spUpdate = (g, Type, Data) => spDeliver({ MessageType: 'SyncPlayGroupUpdate', Data: { GroupId: g.GroupId, Type, Data } });
  const spState = (g, State, Reason) => { g.State = State; spUpdate(g, 'StateUpdate', { State, Reason }); };
  const spCmd = (g, Command, PositionTicks, When = spNow()) => spDeliver({ MessageType: 'SyncPlayCommand', Data: {
    GroupId: g.GroupId, PlaylistItemId: g.queue?.[g.index]?.PlaylistItemId, When: spIso(When), PositionTicks: Math.round(PositionTicks), Command, EmittedAt: spIso() } });
  const spQueueUpdate = (g, Reason) => spUpdate(g, 'PlayQueue', { Reason, LastUpdate: spIso(g.playing ? g.since : spNow()),
    Playlist: g.queue.map(q => ({ ...q })), PlayingItemIndex: g.index, StartPositionTicks: Math.round(g.pos * TICK), IsPlaying: g.playing,
    ShuffleMode: 'Sorted', RepeatMode: 'RepeatNone' });
  // Play for everyone, a little ahead, so every browser starts on the same frame.
  const spStart = g => {
    g.resume = false;
    g.playing = true;
    g.since = spNow() + syncplay.lead;
    spState(g, 'Playing', 'Ready');
    spCmd(g, 'Unpause', g.pos * TICK, g.since);
  };
  const spPause = (g, reason = 'Pause') => {
    g.resume = false;
    g.pos = spPosAt(g);
    g.playing = false;
    spState(g, 'Paused', reason);
    spCmd(g, 'Pause', g.pos * TICK);
  };
  syncplay.groups.push({ GroupId: spId(), GroupName: "Ines's group", State: 'Paused', Participants: ['Ines'],
    queue: [{ ItemId: 'm4', PlaylistItemId: spId() }], index: 0, pos: 754, playing: false, since: 0, resume: false });
  const spDenied = () => new Response('', { status: 403 });
  const spMine = () => syncplay.groups.find(g => g.GroupId === syncplay.mine);
  // Each request: refused without the permission, or (where Jellyfin wants it) outside a group.
  function spRequest(name, body, { create = false, inGroup = true } = {}) {
    syncplay.requests.push({ name, body });
    if (syncplay.access === 'None' || (create && syncplay.access !== 'CreateAndJoinGroups')) return spDenied();
    const g = spMine();
    if (inGroup && !g) return spDenied();
    return g || null;
  }
  const spLeave = (g, who) => {
    g.Participants.splice(g.Participants.indexOf(who), 1);
    if (!g.Participants.length) syncplay.groups.splice(syncplay.groups.indexOf(g), 1);
  };
  const spRoutes = {
    New(body) {
      const r = spRequest('New', body, { create: true, inGroup: false });
      if (r instanceof Response) return r;
      if (r) { spLeave(r, 'Test User'); spUpdate(r, 'GroupLeft', r.GroupId); }
      const g = { GroupId: spId(), GroupName: body.GroupName, State: 'Idle', Participants: ['Test User'], queue: null, index: 0, pos: 0, playing: false, since: 0, resume: false };
      syncplay.groups.push(g);
      syncplay.mine = g.GroupId;
      spUpdate(g, 'GroupJoined', spGroupInfo(g));
      return null;
    },
    Join(body) {
      const r = spRequest('Join', body, { inGroup: false });
      if (r instanceof Response) return r;
      const g = syncplay.groups.find(x => x.GroupId === body.GroupId);
      if (!g) { spDeliver({ MessageType: 'SyncPlayGroupUpdate', Data: { GroupId: body.GroupId, Type: 'GroupDoesNotExist', Data: '' } }); return null; }
      if (r) { spLeave(r, 'Test User'); spUpdate(r, 'GroupLeft', r.GroupId); }
      g.Participants.push('Test User');
      syncplay.mine = g.GroupId;
      spUpdate(g, 'GroupJoined', spGroupInfo(g));
      if (g.queue) {
        // Like Jellyfin: the newcomer gets the video, and the group waits until they're ready.
        spQueueUpdate(g, 'NewPlaylist');
        g.resume = g.playing;
        g.pos = spPosAt(g);
        g.playing = false;
        spState(g, 'Waiting', 'Buffer');
      }
      return null;
    },
    Leave(body) {
      const g = spRequest('Leave', body);
      if (g instanceof Response) return g;
      spLeave(g, 'Test User');
      syncplay.mine = null;
      spUpdate(g, 'GroupLeft', g.GroupId);
      return null;
    },
    SetNewQueue(body) {
      const g = spRequest('SetNewQueue', body);
      if (g instanceof Response) return g;
      g.queue = body.PlayingQueue.map(ItemId => ({ ItemId, PlaylistItemId: spId() }));
      g.index = body.PlayingItemPosition || 0;
      g.pos = (body.StartPositionTicks || 0) / TICK;
      g.playing = false;
      g.resume = true;
      spQueueUpdate(g, 'NewPlaylist');
      spState(g, 'Waiting', 'Play');
      return null;
    },
    Ready(body) {
      const g = spRequest('Ready', body);
      if (g instanceof Response) return g;
      if (g.State !== 'Waiting') return null;
      if (g.resume) spStart(g); else spState(g, 'Paused', 'Ready');
      return null;
    },
    Buffering(body) {
      const g = spRequest('Buffering', body);
      if (g instanceof Response) return g;
      if (g.State === 'Playing') { g.pos = spPosAt(g); g.playing = false; g.resume = true; spState(g, 'Waiting', 'Buffer'); }
      return null;
    },
    Unpause(body) {
      const g = spRequest('Unpause', body);
      if (g instanceof Response) return g;
      if (g.State === 'Paused') spStart(g);
      return null;
    },
    Pause(body) {
      const g = spRequest('Pause', body);
      if (g instanceof Response) return g;
      if (g.State === 'Playing') spPause(g);
      return null;
    },
    Seek(body) {
      const g = spRequest('Seek', body);
      if (g instanceof Response) return g;
      g.resume = g.playing || (g.State === 'Waiting' && g.resume);
      g.pos = body.PositionTicks / TICK;
      g.playing = false;
      spState(g, 'Waiting', 'Seek');
      spCmd(g, 'Seek', body.PositionTicks);
      return null;
    },
    Ping(body) {
      const r = spRequest('Ping', body, { inGroup: false });
      return r instanceof Response ? r : null;
    },
  };
  // What the other people in this browser's group do.
  syncplay.others = {
    join(name) { const g = spMine(); g.Participants.push(name); spUpdate(g, 'UserJoined', name); },
    leave(name) { const g = spMine(); spLeave(g, name); spUpdate(g, 'UserLeft', name); },
    pause() { const g = spMine(); if (g.State === 'Playing') spPause(g); },
    play() { const g = spMine(); if (g.State === 'Paused') spStart(g); },
    seek(sec) { spRoutes.Seek({ PositionTicks: sec * TICK }); syncplay.requests.pop(); },
  };
  syncplay.group = () => spMine();

  // Jellyfin's socket, for SyncPlay's news and commands. Other sockets stay real.
  const RealWebSocket = window.WebSocket;
  class MockSocket extends EventTarget {
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 0;
      if (/[?&]api_key=/i.test(url)) console.error('mock: old Jellyfin sign-in form (api_key=) on the socket');
      syncplay.sockets.push(this);
      setTimeout(() => {
        if (net.down || !/[?&]ApiKey=/.test(url)) return this.close();
        this.readyState = 1;
        this.fire('open');
        this.deliver({ MessageType: 'ForceKeepAlive', Data: 60 });
      }, 30);
    }
    fire(type, init) {
      const e = type === 'message' ? new MessageEvent('message', init) : new Event(type);
      this.dispatchEvent(e);
      this[`on${type}`]?.(e);
    }
    deliver(msg) { if (this.readyState === 1) setTimeout(() => this.fire('message', { data: JSON.stringify(msg) }), 20); }
    send(text) { syncplay.inbound.push(JSON.parse(text)); }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      syncplay.sockets.splice(syncplay.sockets.indexOf(this), 1);
      this.fire('close');
    }
  }
  window.WebSocket = function WebSocket(url, protocols) {
    return /\/jf\/socket(\?|$)/.test(String(url)) ? new MockSocket(String(url)) : new RealWebSocket(url, protocols);
  };

  // ---------- Routes ----------

  const routes = [
    ['POST', /^\/Users\/AuthenticateByName$/, () => ({ AccessToken: 't', User: { Id: 'u', Name: 'Test User' } })],
    ['GET', /^\/Users$/, () => accounts.map(a => ({ ...a, Policy: { ...a.Policy } }))],
    ['POST', /^\/Users\/New$/, (q, m, body) => {
      const a = { Id: `acc${accounts.length + 1}`.padEnd(32, '0'), Name: body.Name, LastActivityDate: null, Policy: { IsAdministrator: false, IsDisabled: false, EnableAllFolders: true, EnabledFolders: [] } };
      accounts.push(a);
      return a;
    }],
    ['POST', /^\/Users\/Password$/, q => { passwordsSet.push(q.get('userId')); return null; }],
    ['POST', /^\/Users\/(\w+)\/Policy$/, (q, m, body) => { accounts.find(a => a.Id === m[1]).Policy = body; return null; }],
    ['DELETE', /^\/Users\/(\w+)$/, (q, m) => { accounts.splice(accounts.findIndex(a => a.Id === m[1]), 1); return null; }],
    ['GET', /^\/Library\/MediaFolders$/, () => ({ Items: [{ Id: 'lib-movies', Name: 'Movies' }, { Id: 'lib-shows', Name: 'Shows' }, { Id: 'lib-anime', Name: 'Anime' }] })],
    ['GET', /^\/System\/Info\/Public$/, () => ({ ServerName: 'sierpinski', Version: '10.10.7' })],
    ['GET', /^\/System\/Configuration\/encoding$/, () => ({ ...encoding })],
    ['POST', /^\/System\/Configuration\/encoding$/, (q, m, body) => { encoding = body; return null; }],
    ['GET', /^\/Users\/u\/Views$/, () => ({ Items: Object.values(libs) })],
    ['GET', /^\/Users\/u\/Items\/Resume$/, () => ({ Items: Object.values(items).filter(i => i.UserData?.PlaybackPositionTicks > 0) })],
    ['GET', /^\/Users\/u\/Items\/Latest$/, p => query(new URLSearchParams({ ParentId: p.get('ParentId'), IncludeItemTypes: p.get('ParentId') === 'lm' ? 'Movie' : 'Series', SortBy: 'DateCreated', SortOrder: 'Descending', Limit: '8' })).Items],
    ['GET', /^\/Users\/u\/Items\/(\w+)$/, (p, [, id]) => items[id] && { ...withCounts(items[id]), MediaSources: sourcesOf(items[id]) }],
    ['POST', /^\/Items\/(\w+)\/PlaybackInfo$/, (p, [, id]) => {
      const sources = sourcesOf(items[id]).map(src => (downloaded[id]
        ? { ...src, MediaStreams: [...src.MediaStreams, { Index: 20, Type: 'Subtitle', Codec: 'srt', Language: downloaded[id],
            DisplayTitle: `${downloaded[id]} · downloaded`, IsTextSubtitleStream: true, IsExternal: true }] }
        : src));
      return { PlaySessionId: `play-${++sessionSeq}`, MediaSources: sources };
    }],
    ['GET', /^\/Items\/(\w+)\/RemoteSearch\/Subtitles\/(\w+)$/, () => [
      { Id: 'r1', ProviderName: 'Provider A', Name: 'Signal Lost · full', Format: 'srt', IsHashMatch: true, DownloadCount: 1200, CommunityRating: 8.6 },
      { Id: 'r2', ProviderName: 'Provider B', Name: 'Signal Lost · forced only', Format: 'srt', IsForced: true, DownloadCount: 300 },
      { Id: 'r3', ProviderName: 'Provider B', Name: 'Signal Lost · alternate', Format: 'ass', DownloadCount: 900, CommunityRating: 7.1 },
    ]],
    ['POST', /^\/Items\/(\w+)\/RemoteSearch\/Subtitles\/(\w+)$/, (p, [, id]) => { downloaded[id] = 'ger'; return null; }],
    ['GET', /^\/Users\/u\/Items$/, p => query(p)],
    ['GET', /^\/Persons$/, p => ({ Items: people.filter(x => x.Name.toLowerCase().includes((p.get('searchTerm') || '').toLowerCase())) })],
    ['GET', /^\/Genres$/, p => ({ Items: [...new Set(Object.values(items).filter(i => inLib(i, p.get('ParentId')) && i.Type !== 'Episode').flatMap(i => i.Genres || []))].sort().map(Name => ({ Name, Id: Name })) })],
    ['GET', /^\/Shows\/NextUp$/, p => ({ Items: (p.get('SeriesId') ? [p.get('SeriesId')] : Object.keys(seasons)).map(nextUpOf).filter(Boolean) })],
    ['GET', /^\/Shows\/(\w+)\/Seasons$/, (p, [, id]) => ({ Items: seasons[id] || [] })],
    ['GET', /^\/Shows\/(\w+)\/Episodes$/, (p, [, id]) => {
      let eps = episodesOf(id);
      if (p.get('seasonId')) eps = eps.filter(e => e.SeasonId === p.get('seasonId'));
      if (p.get('StartItemId')) eps = eps.slice(eps.findIndex(e => e.Id === p.get('StartItemId')));
      const sources = /MediaSources/.test(p.get('Fields') || '');   // Save season asks, for the sizes
      return { Items: eps.slice(0, +(p.get('Limit') || 1e9)).map(e => (sources ? { ...e, MediaSources: sourcesOf(e) } : e)) };
    }],
    ['GET', /^\/Items\/(\w+)\/Similar$/, (p, [, id]) => ({ Items: Object.values(items).filter(i => i.Id !== id && i.Type === items[id]?.Type && (i.Genres || []).some(g => items[id].Genres?.includes(g))).slice(0, 12).map(withCounts) })],
    ['GET', /^\/MediaSegments\/(\w+)$/, (p, [, id]) => ({ Items: items[id]?.Type === 'Episode'
      ? [{ Type: 'Intro', StartTicks: 30 * TICK, EndTicks: 90 * TICK }, { Type: 'Outro', StartTicks: 50 * 60 * TICK, EndTicks: 52 * 60 * TICK }] : [] })],
    ['POST', /^\/Users\/u\/PlayedItems\/(\w+)$/, (p, [, id]) => markPlayed(id, true)],
    ['DELETE', /^\/Users\/u\/PlayedItems\/(\w+)$/, (p, [, id]) => markPlayed(id, false)],
    ['POST', /^\/Users\/u\/FavoriteItems\/(\w+)$/, (p, [, id]) => Object.assign(items[id].UserData, { IsFavorite: true })],
    ['DELETE', /^\/Users\/u\/FavoriteItems\/(\w+)$/, (p, [, id]) => Object.assign(items[id].UserData, { IsFavorite: false })],
    // Watch together: the account's own SyncPlay permission, Jellyfin's clock, and the group.
    // Also whether the account may download (Save to this device): localStorage mock:noContentDownloads says no.
    ['GET', /^\/Users\/Me$/, () => ({ Id: 'u', Name: 'Test User', Policy: { ...accounts[0].Policy, SyncPlayAccess: syncplay.access,
      EnableContentDownloading: !mockFlag('mock:noContentDownloads') } })],
    ['GET', /^\/GetUtcTime$/, () => ({ RequestReceptionTime: spIso(), ResponseTransmissionTime: spIso() })],
    ['GET', /^\/SyncPlay\/List$/, () => (syncplay.access === 'None' ? spDenied() : syncplay.groups.map(spGroupInfo))],
    ['POST', /^\/SyncPlay\/New$/, (p, m, body) => spRoutes.New(body)],
    ['POST', /^\/SyncPlay\/Join$/, (p, m, body) => spRoutes.Join(body)],
    ['POST', /^\/SyncPlay\/Leave$/, (p, m, body) => spRoutes.Leave(body)],
    ['POST', /^\/SyncPlay\/SetNewQueue$/, (p, m, body) => spRoutes.SetNewQueue(body)],
    ['POST', /^\/SyncPlay\/Ready$/, (p, m, body) => spRoutes.Ready(body)],
    ['POST', /^\/SyncPlay\/Buffering$/, (p, m, body) => spRoutes.Buffering(body)],
    ['POST', /^\/SyncPlay\/Unpause$/, (p, m, body) => spRoutes.Unpause(body)],
    ['POST', /^\/SyncPlay\/Pause$/, (p, m, body) => spRoutes.Pause(body)],
    ['POST', /^\/SyncPlay\/Seek$/, (p, m, body) => spRoutes.Seek(body)],
    ['POST', /^\/SyncPlay\/Ping$/, (p, m, body) => spRoutes.Ping(body)],
  ];
  // Marking a show marks all of its episodes, as Jellyfin does.
  function markPlayed(id, on) {
    const targets = items[id].Type === 'Series' ? [items[id], ...episodesOf(id)] : [items[id]];
    targets.forEach(i => Object.assign(i.UserData, { Played: on, PlaybackPositionTicks: 0, PlayedPercentage: 0 }));
    return items[id].UserData;
  }

  // ---------- Jellyseerr ----------
  // TMDB titles that aren't in the library, some already requested, plus one that is.

  const seerrUser = { id: 1, displayName: 'Test User', username: 'Test User', permissions: 2 };
  let seerrLinked = true;
  // Sonarr's queue as Jellyseerr passes it on: Penumbra Station's season 2 has only just started,
  // though Jellyseerr already calls the show partly available (season 1 is in the library).
  const penumbraQueue = [
    { mediaType: 'tv', title: 'Penumbra.Station.S02E01.1080p.WEB', size: 4e9, sizeLeft: 3.9e9, status: 'downloading', episode: { seasonNumber: 2, episodeNumber: 1 } },
    { mediaType: 'tv', title: 'Penumbra.Station.S02E02.1080p.WEB', size: 4e9, sizeLeft: 4e9, status: 'queued', episode: { seasonNumber: 2, episodeNumber: 2 } },
  ];
  const tmdb = [
    { id: 9001, mediaType: 'movie', title: 'The Drowned Archive', releaseDate: '2021-05-04', voteAverage: 7.2, c: 2 },
    { id: 9002, mediaType: 'tv', name: 'Penumbra Station', firstAirDate: '2019-09-12', voteAverage: 8.1, c: 4, mediaInfo: { status: 4, downloadStatus: penumbraQueue } },
    { id: 9003, mediaType: 'movie', title: 'Iron Lullaby', releaseDate: '2024-01-20', voteAverage: 6.4, c: 7, mediaInfo: { status: 2 } },
    { id: 9004, mediaType: 'movie', title: 'Signal to Noise', releaseDate: '2018-10-02', voteAverage: 6.9, c: 6 },
    { id: 9005, mediaType: 'tv', name: 'Lighthouse Protocol', firstAirDate: '2022-03-01', voteAverage: 7.6, c: 1 },
    { id: 9006, mediaType: 'movie', title: 'Cold Signal', releaseDate: '2012-02-17', voteAverage: 5.8, c: 3 },
    { id: 9007, mediaType: 'movie', title: 'The Long Night', releaseDate: '2024-02-02', voteAverage: 7.4, c: 0, mediaInfo: { status: 5 } },
    { id: 9008, mediaType: 'person', name: 'Mara Kessler' },
    { id: 9010, mediaType: 'tv', name: 'Harbor Lights', firstAirDate: '2023-01-03', voteAverage: 7.9, c: 2, mediaInfo: { status: 4 } },
    { id: 9011, mediaType: 'tv', name: 'Starfall Courier', firstAirDate: '2025-04-06', voteAverage: 8.4, c: 4, anime: true, trending: true },
    { id: 9012, mediaType: 'tv', name: 'Moonlit Relay', firstAirDate: '2026-01-10', voteAverage: 7.8, c: 6, anime: true },
    { id: 9013, mediaType: 'tv', name: 'Paper Lantern District', firstAirDate: '2024-10-02', voteAverage: 8.0, c: 1, anime: true, mediaInfo: { status: 5 } },
    { id: 9014, mediaType: 'movie', title: 'Tidewater', releaseDate: '2026-12-11', voteAverage: 0, c: 5, upcoming: true },
    { id: 9015, mediaType: 'tv', name: 'Second Shift', firstAirDate: '2026-11-20', voteAverage: 0, c: 3, upcoming: true },
  ].map(m => ({ overview: 'A crew answers a distress call from a station that should not exist.', posterPath: m.c != null ? `/mock-${m.c}.jpg` : null, ...m }));
  const tvDetails = {
    9002: { seasons: [0, 1, 2, 3].map(n => ({ seasonNumber: n, episodeCount: 8 })),
            mediaInfo: { status: 4, downloadStatus: penumbraQueue, seasons: [{ seasonNumber: 1, status: 5 }], requests: [{ status: 2, seasons: [{ seasonNumber: 2 }] }] } },
    9005: { seasons: [1, 2].map(n => ({ seasonNumber: n, episodeCount: 10 })) },
    9010: { seasons: [1, 2, 3].map(n => ({ seasonNumber: n, episodeCount: 8 })),
            mediaInfo: { status: 4, seasons: [{ seasonNumber: 1, status: 5 }, { seasonNumber: 2, status: 5 }] } },
    9011: { seasons: [1, 2].map(n => ({ seasonNumber: n, episodeCount: 12 })) },
    9012: { seasons: [{ seasonNumber: 1, episodeCount: 13 }] },
  };
  const ago = days => new Date(Date.now() - days * 86400e3).toISOString();
  let requestId = 4;
  const seerrRequests = [
    { id: 1, status: 1, type: 'movie', media: { tmdbId: 9003, status: 2 }, requestedBy: { id: 2, displayName: 'Ines' }, createdAt: ago(1) },
    { id: 2, status: 2, type: 'tv', media: { tmdbId: 9002, status: 4, downloadStatus: penumbraQueue, seasons: [{ seasonNumber: 1, status: 5 }] }, seasons: [{ seasonNumber: 2 }], requestedBy: seerrUser, createdAt: ago(3) },
    { id: 3, status: 4, type: 'movie', media: { tmdbId: 9006, status: 1 }, requestedBy: seerrUser, createdAt: ago(9) },
    { id: 4, status: 5, type: 'movie', media: { tmdbId: 9007, status: 5 }, requestedBy: { id: 2, displayName: 'Ines' }, createdAt: ago(40) },
  ];
  const byTmdb = id => tmdb.find(m => m.id === +id);
  const page = results => ({ page: 1, totalPages: 1, totalResults: results.length, results });
  const REQUEST_FILTERS = { pending: r => r.status === 1, processing: r => r.status === 2 && r.media.status === 3,
    available: r => r.status === 5 || r.media.status >= 4, failed: r => r.status === 4 };
  const denied = { status: 403, body: { message: 'You do not have permission to access this endpoint' } };
  const seerrRoutes = [
    ['GET', /^\/status$/, () => ({ version: '2.7.3' }), true],
    ['GET', /^\/settings\/public$/, () => ({ applicationUrl: '' }), true],
    ['GET', /^\/auth\/me$/, () => (seerrLinked ? seerrUser : denied), true],
    ['POST', /^\/auth\/(jellyfin|local)$/, (p, m, body) => {
      if (body.password === 'wrong') return { status: 401, body: { message: 'Unauthorized' } };
      seerrLinked = true;
      return seerrUser;
    }, true],
    ['POST', /^\/auth\/logout$/, () => { seerrLinked = false; return { status: 'ok' }; }, true],
    ['GET', /^\/search$/, p => {
      const q = (p.get('query') || '').toLowerCase();
      const results = tmdb.filter(m => (m.title || m.name).toLowerCase().includes(q));
      return { page: 1, totalPages: 1, totalResults: results.length, results };
    }],
    ['GET', /^\/movie\/(\d+)$/, (p, [, id]) => byTmdb(id)],
    ['GET', /^\/discover\/trending$/, () => page(tmdb.filter(m => m.trending || [9001, 9004, 9005].includes(m.id)))],
    ['GET', /^\/discover\/tv$/, p => page(tmdb.filter(m => m.mediaType === 'tv' && (p.get('genre') !== '16' || m.anime)))],
    ['GET', /^\/discover\/movies\/upcoming$/, () => page(tmdb.filter(m => m.upcoming && m.mediaType === 'movie'))],
    ['GET', /^\/discover\/tv\/upcoming$/, () => page(tmdb.filter(m => m.upcoming && m.mediaType === 'tv'))],
    ['GET', /^\/tv\/(\d+)$/, (p, [, id]) => byTmdb(id) && { ...byTmdb(id), ...tvDetails[id] }],
    ['GET', /^\/request$/, p => {
      const list = seerrRequests.filter(REQUEST_FILTERS[p.get('filter')] || (() => true));
      return { pageInfo: { results: list.length }, results: list };
    }],
    ['POST', /^\/request$/, (p, m, body) => {
      const r = { id: ++requestId, status: 2, type: body.mediaType, media: { tmdbId: body.mediaId, status: 3 },
        seasons: (body.seasons || []).map(seasonNumber => ({ seasonNumber })), requestedBy: seerrUser, createdAt: new Date().toISOString() };
      seerrRequests.unshift(r);
      byTmdb(body.mediaId).mediaInfo = { status: 3 };
      return r;
    }],
    ['POST', /^\/request\/(\d+)\/(approve|decline|retry)$/, (p, [, id, act]) => {
      const r = seerrRequests.find(x => x.id === +id);
      r.status = act === 'decline' ? 3 : 2;
      if (act !== 'decline') r.media.status = 3;
      return r;
    }],
    ['DELETE', /^\/request\/(\d+)$/, (p, [, id]) => { seerrRequests.splice(seerrRequests.findIndex(x => x.id === +id), 1); return null; }],
    // Jellyseerr's own admin routes: only its admins (permission bit 2) get them.
    ['GET', /^\/settings\/jobs$/, () => (seerrUser.permissions & 2 ? seerrJobsNow() : denied)],
    ['POST', /^\/settings\/jobs\/([\w-]+)\/(run|cancel)$/, (p, [, id, act]) => (seerrUser.permissions & 2 ? seerrJobAct(id, act) : denied)],
    ['POST', /^\/settings\/jobs\/([\w-]+)\/schedule$/, (p, [, id], body) => (seerrUser.permissions & 2 ? seerrJobAct(id, 'schedule', body.schedule) : denied)],
    ['GET', /^\/settings\/cache$/, () => (seerrUser.permissions & 2 ? {
      apiCaches: seerrCaches, imageCache: { tmdb: { size: 48e6, imageCount: 812 }, avatar: { size: 2e5, imageCount: 4 } },
    } : denied)],
    ['POST', /^\/settings\/cache\/([\w-]+)\/flush$/, (p, [, id]) => {
      if (!(seerrUser.permissions & 2)) return denied;
      const c = seerrCaches.find(x => x.id === id);
      if (!c) return undefined;
      c.stats = { hits: 0, misses: 0, keys: 0, ksize: 0, vsize: 0 };
      return null;
    }],
    ['GET', /^\/user$/, p => {
      const skip = +p.get('skip') || 0, take = +p.get('take') || 10;
      return { pageInfo: { results: seerrUsers.length }, results: seerrUsers.slice(skip, skip + take) };
    }],
    ['GET', /^\/user\/(\d+)\/settings\/permissions$/, (p, [, id]) => seerrUsers.find(u => u.id === +id) && { permissions: seerrUsers.find(u => u.id === +id).permissions }],
    ['POST', /^\/user\/(\d+)\/settings\/permissions$/, (p, [, id], body) => {
      if (!(seerrUser.permissions & (2 | 8))) return denied;
      const u = seerrUsers.find(x => x.id === +id);
      if (!u) return undefined;
      u.permissions = body.permissions;
      return { permissions: u.permissions };
    }],
  ];

  // Jellyseerr's jobs (as Seerr 3.5 lists them with Jellyfin), for the Jobs tab. A run takes 3
  // seconds; the pause schedule is 29 February.
  const seerrJobs = [
    ['jellyfin-recently-added-scan', 'Jellyfin Recently Added Scan', 'process', 'minutes', '0 */5 * * * *'],
    ['jellyfin-full-scan', 'Jellyfin Full Library Scan', 'process', 'hours', '0 0 3 * * *'],
    ['radarr-scan', 'Radarr Scan', 'process', 'hours', '0 0 4 * * *'],
    ['sonarr-scan', 'Sonarr Scan', 'process', 'hours', '0 30 4 * * *'],
    ['availability-sync', 'Media Availability Sync', 'process', 'hours', '0 0 5 * * *'],
    ['download-sync', 'Download Sync', 'command', 'seconds', '0 * * * * *'],
    ['download-sync-reset', 'Download Sync Reset', 'command', 'hours', '0 0 1 * * *'],
    ['image-cache-cleanup', 'Image Cache Cleanup', 'process', 'hours', '0 0 5 * * *'],
    ['process-blocklisted-tags', 'Process Blocklisted Tags', 'process', 'hours', '0 30 1 */7 * *'],
  ].map(([id, name, type, interval, cronSchedule]) => ({ id, name, type, interval, cronSchedule, runningUntil: 0 }));
  const seerrJobLog = [];
  // The next time a (simple) schedule fires, close enough for the preview.
  const nextRun = cron => {
    if (cron === '0 0 4 29 2 *') return '2028-02-29T04:00:00.000Z';
    const every = /^0 \*\/(\d+) /.exec(cron);
    return new Date(Date.now() + (every ? +every[1] * 60e3 : cron.startsWith('0 * ') ? 60e3 : 6 * 3600e3)).toISOString();
  };
  const seerrJobsNow = () => seerrJobs.map(({ runningUntil, ...j }) => ({ ...j, nextExecutionTime: nextRun(j.cronSchedule), running: runningUntil > Date.now() }));
  function seerrJobAct(id, act, schedule) {
    const j = seerrJobs.find(x => x.id === id);
    if (!j) return { status: 404, body: { status: 404, message: 'Job not found.' } };
    if (act === 'run' && j.type === 'process') j.runningUntil = Date.now() + 3000;
    if (act === 'cancel') j.runningUntil = 0;
    if (act === 'schedule') {
      // Like node-schedule: six numeric fields, and a date that comes round.
      if (!/^(\S+ ){5}\S+$/.test(schedule || '') || / (30|31) 2 /.test(` ${schedule} `)) return { status: 400, body: { status: 400, message: 'Invalid job schedule.' } };
      j.cronSchedule = schedule;
    }
    seerrJobLog.push([new Date().toISOString(), seerrUser.displayName, id, act, schedule || '', 200].join('\t'));
    return seerrJobsNow().find(x => x.id === id);
  }
  const seerrCaches = [
    { id: 'tmdb', name: 'TMDb API', stats: { hits: 1840, misses: 212, keys: 196, ksize: 9000, vsize: 4e6 } },
    { id: 'radarr', name: 'Radarr API', stats: { hits: 51, misses: 9, keys: 4, ksize: 100, vsize: 2e4 } },
    { id: 'sonarr', name: 'Sonarr API', stats: { hits: 77, misses: 12, keys: 6, ksize: 120, vsize: 3e4 } },
  ];
  // Jellyseerr's users, made from Jellyfin accounts when they first sign in to it (Kenji and
  // Guest haven't yet). 32: Request.
  const seerrUsers = [
    { id: 1, displayName: 'Test User', jellyfinUserId: 'u', permissions: 2 },
    { id: 2, displayName: 'Ines', jellyfinUserId: 'b'.repeat(32), permissions: 32 },
  ];
  // wapa-box's route to the jobs (nginx: access.sh checks, then Jellyseerr's API key). Off: the
  // route isn't there (a Jellyseerr elsewhere), and nginx answers with the app's page.
  const seerrJobsProxy = { on: true, outsideNoTwoFactor: false };
  function seerrJobsFetch(url, method) {
    if (!seerrJobsProxy.on) return new Response('<!doctype html><title>wapa-box</title>', { status: 200, headers: { 'Content-Type': 'text/html' } });
    const html = status => new Response(`<html><body>${status}</body></html>`, { status, headers: { 'Content-Type': 'text/html' } });
    const p = url.slice('/seerr-jobs/settings/jobs'.length);
    let m;
    const ok = (method === 'GET' && p === '') || (method === 'POST' && (m = /^\/([a-z0-9-]{1,64})\/(run|cancel)$/.exec(p)
      || /^\/([a-z0-9-]{1,64})\/schedule\/([0-9*/,-]{1,40}(?:_[0-9*/,-]{1,40}){5})$/.exec(p)));
    if (!ok) return html(404);
    if (who.seerr !== 'jobs' && !who.admin) return html(403);
    if (seerrJobsProxy.outsideNoTwoFactor) return html(401);
    if (!m) return json(seerrJobsNow());
    const out = seerrJobAct(m[1], m[2] && !m[2].includes('_') ? m[2] : 'schedule', m[2]?.includes('_') ? m[2].split('_').join(' ') : undefined);
    return out.status >= 400 ? json(out.body, out.status) : json(out);
  }

  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  function seerrFetch(u, method, body) {
    for (const [m, re, fn, open] of seerrRoutes) {
      const match = method === m && u.pathname.match(re);
      if (!match) continue;
      if (!open && !seerrLinked) return json(denied.body, 403);
      const out = fn(u.searchParams, match, body);
      if (out === null) return new Response(null, { status: 204 });
      if (out === undefined) return json({ message: 'Not found' }, 404);
      return out.status >= 400 && out.body ? json(out.body, out.status) : json(out);
    }
    return json({ message: 'Not found' }, 404);
  }

  // ---------- Transmission ----------
  // Open and public-domain titles, so the demo shows every state: downloading, waiting, paused, done.

  const TR_SESSION = 'mock-transmission-session';
  let trQuiet = false;
  // Session settings the Limits dialog reads and changes.
  const trSettings = {
    'alt-speed-down': 2000, 'alt-speed-up': 200, 'alt-speed-time-enabled': false,
    'alt-speed-time-begin': 1140, 'alt-speed-time-end': 1380, 'alt-speed-time-day': 127,
    'speed-limit-down-enabled': false, 'speed-limit-down': 5000, 'speed-limit-up-enabled': true, 'speed-limit-up': 500,
    seedRatioLimited: true, seedRatioLimit: 2, 'peer-limit-global': 200, 'peer-limit-per-torrent': 50,
    'dht-enabled': true, 'pex-enabled': true, 'lpd-enabled': false, 'utp-enabled': true,
  };
  const trRate = t => (trQuiet ? trSettings['alt-speed-down'] * 1000 / 2 : t.speed);
  let trNext = 6;
  const trList = [
    { id: 1, name: 'Big Buck Bunny (2008) 1080p', size: 6.9e8, done: 4.4e8, speed: 1.4e6, status: 4, meta: 1, peers: 23, added: 5 },
    { id: 2, name: 'Debian 13 netinst amd64', size: 7.5e8, done: 1.6e8, speed: 3.1e6, status: 4, meta: 1, peers: 41, added: 4 },
    { id: 3, name: 'Night of the Living Dead (1968)', size: 1.4e9, done: 1.4e9, speed: 0, status: 6, meta: 1, peers: 6, added: 1 },
    { id: 4, name: 'Sintel (2010) 4K', size: 4.2e9, done: 1.3e9, speed: 2.2e6, status: 0, meta: 1, peers: 0, added: 3 },
    { id: 5, name: 'Tears of Steel (2012) 1080p', size: 1.1e9, done: 0, speed: 1.8e6, status: 3, meta: 1, peers: 0, added: 2 },
  ];
  let trAt = Date.now();
  // Moves downloads along since the last call; finished ones start sharing.
  function trAdvance() {
    const dt = (Date.now() - trAt) / 1000;
    trAt = Date.now();
    for (const t of trList) {
      if (t.status !== 4 || t.meta < 1) continue;
      t.done = Math.min(t.size, t.done + trRate(t) * dt);
      if (t.done >= t.size) t.status = 6;
    }
  }
  const trView = t => ({
    id: t.id, hashString: `mockhash${t.id}`, name: t.name, status: t.status, percentDone: t.meta < 1 ? 0 : t.done / t.size,
    rateDownload: t.status === 4 && t.meta >= 1 ? trRate(t) : 0,
    rateUpload: t.status === 6 ? 2.1e5 : t.status === 4 ? 6e4 : 0,
    eta: t.status === 4 && t.meta >= 1 ? Math.round((t.size - t.done) / trRate(t)) : -1,
    sizeWhenDone: t.size, leftUntilDone: t.size - t.done, peersConnected: t.status ? t.peers : 0,
    error: 0, errorString: '', addedDate: 1793000000 + t.added * 3600, metadataPercentComplete: t.meta,
  });
  const trIds = a => (a.ids ? trList.filter(t => a.ids.includes(t.id)) : trList);
  // The "name" field of a .torrent file, read straight from its bencoded bytes.
  const torrentName = b64 => {
    const text = atob(b64);
    const m = text.match(/4:name(\d+):/);
    return m ? text.substr(m.index + m[0].length, +m[1]) : 'Uploaded torrent';
  };
  function trAdd(name) {
    const dupe = trList.find(t => t.name === name);
    if (dupe) return { 'torrent-duplicate': { id: dupe.id, name: dupe.name, hashString: 'mock' } };
    const t = { id: trNext++, name, size: 9e8 + Math.random() * 2e9, done: 0, speed: 2.5e6, status: 4, meta: 0, peers: 12, added: 10 + trNext };
    setTimeout(() => { t.meta = 1; }, 3000);   // a magnet link takes a moment to fetch the file list
    trList.push(t);
    return { 'torrent-added': { id: t.id, name: t.name, hashString: 'mock' } };
  }
  const trMethods = {
    'session-get': () => ({ version: '4.1.0 (mock)', 'rpc-version': 18, 'download-dir': '/srv/media/Downloads',
      'alt-speed-enabled': trQuiet, ...trSettings }),
    'session-set': a => {
      if ('alt-speed-enabled' in a) trQuiet = !!a['alt-speed-enabled'];
      for (const k of Object.keys(trSettings)) if (k in a) trSettings[k] = a[k];
      return {};
    },
    'torrent-reannounce': a => { trIds(a).forEach(t => { t.peers += 8; }); return {}; },
    'queue-move-top': a => { trIds(a).forEach(t => { if (t.status === 3) t.status = 4; }); return {}; },
    'torrent-get': () => ({ torrents: trList.map(trView) }),
    'torrent-start': a => { trIds(a).forEach(t => { t.status = t.done >= t.size ? 6 : 4; }); return {}; },
    'torrent-stop': a => { trIds(a).forEach(t => { t.status = 0; }); return {}; },
    'torrent-remove': a => { for (const t of trIds(a)) trList.splice(trList.indexOf(t), 1); return {}; },
    'torrent-add': a => trAdd(a.metainfo ? torrentName(a.metainfo)
      : decodeURIComponent((a.filename.match(/[?&]dn=([^&]+)/) || [])[1] || '').replace(/\+/g, ' ') || a.filename.split('/').pop() || 'Magnet download'),
    'free-space': a => ({ path: a.path, 'size-bytes': 1.37e12 }),
  };
  function trFetch(opts) {
    const h = opts.headers || {};
    if (!/Token="/.test(h.Authorization || '')) return new Response('', { status: 401 });
    if (h['X-Transmission-Session-Id'] !== TR_SESSION) {
      return new Response('', { status: 409, headers: { 'X-Transmission-Session-Id': TR_SESSION } });
    }
    const { method, arguments: args = {} } = JSON.parse(opts.body);
    trAdvance();
    const fn = trMethods[method];
    const body = fn ? { result: 'success', arguments: fn(args) } : { result: 'method name not recognized' };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }

  // A styled (ASS) subtitle file: dialogue, a positioned sign, and a colored, fading song line.
  const ASS_FILE = `[Script Info]
ScriptType: v4.00+
PlayResX: 1280
PlayResY: 720

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Liberation Sans,48,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,3,1,2,40,40,40,1
Style: Sign,Liberation Sans,40,&H001E14E0,&H000000FF,&H00FFFFFF,&H00000000,1,0,0,0,100,100,2,0,1,2,0,5,10,10,10,1
Style: Song,Liberation Sans,38,&H00FFD6A0,&H000000FF,&H00400020,&H00000000,0,1,0,0,100,100,0,0,1,2,0,8,40,40,30,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${Array.from({ length: 360 }, (_, n) => {
    const t = s => `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}.00`;
    const a = 1 + n * 5;
    return [
      `Dialogue: 0,${t(a)},${t(a + 4)},Default,,0,0,0,,The ferry leaves at dawn. Don't be late.`,
      n % 2 ? `Dialogue: 1,${t(a)},${t(a + 4)},Sign,,0,0,0,,{\\pos(980,180)\\frz-8}HARBOR OFFICE` : '',
      n % 3 === 0 ? `Dialogue: 0,${t(a)},${t(a + 4)},Song,,0,0,0,,{\\fad(400,400)}♪ Lights across the water ♪` : '',
    ].filter(Boolean).join('\n');
  }).join('\n')}
`;

  // The server's update check (check-updates.sh) as it would report on an older install.
  const UPDATES = {
    checked: new Date(Date.now() - 3 * 3600e3).toISOString(),
    wapa: { branch: 'main', behind: 2, latest: 'Downloads: quiet hours' },
    packages: [{ name: 'jellyfin-server', from: '10.11.1-1', to: '10.11.2-1' }, { name: 'transmission-cli', from: '4.1.0-1', to: '4.1.1-1' }],
    otherPackages: 14,
    shoko: { installed: 'v5.3.3', latest: 'v5.3.3' },
    seerr: { installed: '2.7.3-1', latest: '2.7.4-1' },
    // Jellyfin's lockdown: remote access was switched back on in Jellyfin's dashboard yesterday.
    lockdown: {
      ok: false,
      checks: [
        { id: 'port', name: "Jellyfin's own port (8096)", state: 'ok', text: 'Only answers on this machine', run: null, fix: null, since: null },
        { id: 'discovery', name: 'Auto-discovery', state: 'ok', text: 'Off', run: null, fix: null, since: null },
        { id: 'remote', name: 'Remote access', state: 'bad', text: 'On: Jellyfin takes connections from outside the home network.', run: './setup.sh security', fix: null, since: new Date(Date.now() - 27 * 3600e3).toISOString() },
        { id: 'dlna', name: 'DLNA plugin', state: 'ok', text: 'Not installed', run: null, fix: null, since: null },
        { id: 'quickconnect', name: 'Quick Connect', state: 'ok', text: 'On, so QR login works', run: null, fix: null, since: null },
      ],
    },
    errors: [],
  };

  // The System updates page's server side (system-trigger.sh and system-update.sh): a pretend
  // run of about ten seconds that ends with a new kernel, so the restart button shows.
  const sys = { status: null, log: '', running: false, kernel: false, down: false, denied: false, tick: 300, kiosk: { running: true }, kioskRestarts: 0 };
  // Jellyfin's transcoding settings, and the server's health with a graphics card test (gpu.sh)
  // that found an Intel iGPU working with Quick Sync.
  let encoding = { HardwareAccelerationType: 'none', VaapiDevice: '/dev/dri/renderD128', QsvDevice: '', EnableHardwareEncoding: true,
    HardwareDecodingCodecs: ['h264', 'vc1'], EnableTonemapping: false, H264Crf: 23, EncoderPreset: 'auto' };
  const GPU = {
    checked: new Date(Date.now() - 2 * 3600e3).toISOString(), method: 'qsv', card: 'Alder Lake-S GT1 [UHD Graphics 770]', problems: [],
    cards: [{ vendor: 'intel', name: 'Alder Lake-S GT1 [UHD Graphics 770]', pci: '0000:00:02.0', id: '0x4680', driver: 'i915',
      node: '/dev/dri/renderD128', method: 'qsv', info: 'Intel iHD driver for Intel(R) Gen Graphics - 25.3.4', problem: '', tonemap: true,
      encode: ['h264', 'hevc', 'av1'], decode: ['h264', 'hevc', 'vp9', 'av1', 'mpeg2video', 'vc1', 'vp8', 'hevc10', 'vp910'] }],
    jellyfin: { HardwareAccelerationType: 'qsv', EnableHardwareEncoding: true, HardwareDecodingCodecs: ['h264', 'hevc', 'vp9', 'av1', 'mpeg2video', 'vc1', 'vp8'],
      EnableDecodingColorDepth10Hevc: true, EnableDecodingColorDepth10Vp9: true, AllowHevcEncoding: true, AllowAv1Encoding: true,
      EnableTonemapping: true, QsvDevice: '/dev/dri/renderD128' },
  };
  const health = () => ({
    uptime: 3 * 86400 + 4 * 3600 + 120 + Math.floor(performance.now() / 1000), load: [0.42, 0.51, 0.47], cpus: 12, name: 'wapa-box', port: '8080', mdns: true,
    memory: { total: 64e9, available: 51.2e9 },
    temps: [{ kind: 'CPU', c: 47 }, { kind: 'GPU', c: 44 }, { kind: 'Drive', c: 36 }],
    disks: [{ mount: '/', size: 500e9, avail: 382e9 }, { mount: '/mnt/media', size: 8e12, avail: 1.4e12 }, { mount: '/mnt/anime', size: 4e12, avail: 0.15e12 }],
    addresses: ['192.168.1.20'],
    services: [{ name: 'jellyfin', state: 'active' }, { name: 'nginx', state: 'active' }, { name: 'transmission', state: 'active' },
      { name: 'shoko-server', state: 'active' }, { name: 'jellyseerr', state: 'active' }, { name: 'sshd', state: 'active' }, { name: 'avahi-daemon', state: 'active' }],
    gpu: sys.noGpuTest ? null : GPU,
    kiosk: sys.kiosk,
  });
  const SYS_SCRIPT = [
    ['step', 'Arch packages'], ':: Synchronizing package databases...', ' core downloading...', ' extra downloading...',
    ' warning: archlinux-keyring-20261020-1 is up to date -- skipping', ':: Starting full system upgrade...',
    'resolving dependencies...', 'Packages (16) jellyfin-server-10.11.2-1  jellyfin-web-10.11.2-1  linux-6.17.6.arch1-1  transmission-cli-4.1.1-1 ...',
    '(1/16) upgrading jellyfin-server', '(2/16) upgrading jellyfin-web', '(3/16) upgrading linux',
    ':: Running post-transaction hooks...', '(1/3) Updating module dependencies...', '(2/3) Updating linux initcpios...',
    ['end', 'done', '16 packages updated'],
    ['step', 'wapa-box and Shoko Server'], 'Updating 83ea6db..6c6d56d', 'Fast-forward', ' web/js/system.js | 312 +++++',
    ':: Shoko Server v5.3.3 is already installed', ':: Copying the front end to /usr/share/webapps/wapa-box', ':: Installed.',
    ['end', 'done', 'Up to date at "System updates from the app"'],
    ['step', 'Jellyseerr'], '==> Making package: jellyseerr 2.7.4-1', '==> Starting build()...', 'yarn install v1.22.22',
    '[4/4] Building fresh packages...', '==> Finished making: jellyseerr 2.7.4-1', 'loading packages...', '(1/1) upgrading jellyseerr',
    ['end', 'done', 'Updated jellyseerr to 2.7.4-1'],
    ['step', 'Restart services'], 'Restarting jellyfin.service', 'Restarting transmission.service', 'Restarting jellyseerr.service',
    ['end', 'done', 'Restarted jellyfin transmission jellyseerr'],
    ['step', 'Check for updates'], 'Update check written to /var/lib/wapa-box/updates.json', ['end', 'done', 'The list of updates is current'],
    '', 'A new kernel was installed. Restart the server to start using it.',
  ];
  // The Update wapa-box button (system-update.sh wapa): wapa-box alone, no restart needed.
  const WAPA_SCRIPT = [
    ['step', 'wapa-box'], 'Updating 83ea6db..6c6d56d', 'Fast-forward', ' web/js/system.js | 48 +++++',
    ':: Copying the front end to /usr/share/webapps/wapa-box', ':: Installed.',
    ['end', 'done', 'Up to date at "Downloads: quiet hours"'],
    ['step', 'Check for updates'], 'Update check written to /var/lib/wapa-box/updates.json', ['end', 'done', 'The list of updates is current'],
  ];
  function sysStart(mode = 'all') {
    const started = new Date().toISOString();
    const script = mode === 'wapa' ? WAPA_SCRIPT : SYS_SCRIPT;
    Object.assign(sys, { running: true, log: `==== ${started}  ${mode === 'wapa' ? 'wapa-box' : 'system'} update\n` });
    sys.status = { state: 'running', started, finished: null, steps: [], restartNeeded: false, mode, by: 'page' };
    let i = 0;
    const timer = setInterval(() => {
      const item = script[i++];
      if (item === undefined) {
        clearInterval(timer);
        sys.log += `\n==== Finished at ${new Date().toISOString()}\n`;
        if (mode === 'wapa') {
          sys.running = false;
          Object.assign(sys.status, { state: 'done', finished: new Date().toISOString() });
          Object.assign(UPDATES, { checked: new Date().toISOString(), wapa: { ...UPDATES.wapa, behind: 0 } });
          return;
        }
        Object.assign(sys, { running: false, kernel: true });
        Object.assign(sys.status, { state: 'done', finished: new Date().toISOString(), restartNeeded: true });
        Object.assign(UPDATES, { checked: new Date().toISOString(), wapa: { ...UPDATES.wapa, behind: 0 }, packages: [], otherPackages: 0, seerr: { installed: '2.7.4-1', latest: '2.7.4-1' } });
      } else if (typeof item === 'string') {
        sys.log += `${item}\n`;
      } else if (item[0] === 'step') {
        sys.log += `\n== ${item[1]} ==\n`;
        sys.status.steps.push({ name: item[1], state: 'running', detail: '' });
      } else {
        sys.log += `${item[2]}\n`;
        Object.assign(sys.status.steps.at(-1), { state: item[1], detail: item[2] });
      }
    }, sys.tick);
  }
  // The Repair button (repair.sh, through system-trigger.sh): a pretend repair of a few seconds.
  // sys.repair.outcome picks how it ends: 'needs' (Jellyseerr's link needs the Jellyfin password,
  // until a repair is sent one), 'ok', or 'fail' (the web server doesn't start; the log says why).
  // posts keeps what each start sent (the body only: the address never has the password).
  sys.repair = { status: null, running: false, outcome: 'needs', posts: [], log: '' };
  function repairStart(login) {
    const r = sys.repair;
    const started = new Date().toISOString();
    const withPw = !!login?.password;
    const outcome = r.outcome === 'needs' && withPw ? 'ok' : r.outcome;
    Object.assign(r, { running: true, log: `==== ${started}  repair (by page)\n` });
    r.status = { state: 'running', started, finished: null, by: 'page', steps: [], needs: [], services: [], problem: null };
    sys.running = true;
    const script = [
      ['install', 'Settings and services', 'done', 'Set up again: settings, file permissions, services, the web server, and the TV screen',
        [':: Copying the front end to /usr/share/webapps/wapa-box', ':: Fixed: /etc/wapa-box.conf is readable again (644)', ':: Installed.']],
      ['jellyfin', 'Jellyfin', 'done', 'Works', ["   + Signed in to Jellyfin with wapa-box's own key"]],
      ['shoko', 'Shoko (anime)', 'done', 'Works', ['   + Shoko Server is running', "   + Jellyfin's Shoko plugin is signed in to Shoko"]],
      outcome === 'needs'
        ? ['seerr', 'Requests (Jellyseerr)', 'needs', 'Needs you: see below', ['error: No answer was given for: Password for your Jellyfin admin']]
        : ['seerr', 'Requests (Jellyseerr)', 'done', 'Works', withPw
          ? [`   + Signed in to Jellyfin as ${login.user}`, '   + Jellyseerr is connected to Jellyfin, with its admin']
          : ['   + Its setup is done']],
      ['arr', 'Automation (Sonarr, Radarr, Prowlarr)', 'skipped', 'Not installed', []],
      outcome === 'fail'
        ? ['health', 'Check that everything answers', 'failed', "Still not working: nginx rejects its configuration.",
          ['Starting nginx again (failed)', 'nginx: [emerg] unknown directive "proxy_passs" in /etc/nginx/sites-enabled/wapa-box.conf:212',
            'nginx: configuration file /etc/nginx/nginx.conf test failed']]
        : ['health', 'Check that everything answers', 'done', 'Everything answers. Started again: Requests (Jellyseerr)', ['Starting seerr again (inactive)']],
    ];
    let i = 0;
    const timer = setInterval(() => {
      const s = script[i++];
      if (!s) {
        clearInterval(timer);
        const failed = r.status.steps.some(x => x.state === 'failed');
        r.log += `\n==== Finished${failed ? ' with problems' : ''} at ${new Date().toISOString()}\n`;
        r.status.services = [{ name: 'nginx', label: 'Web server', state: failed ? 'failed' : 'active' }, { name: 'jellyfin', label: 'Jellyfin', state: 'active' },
          { name: 'seerr', label: 'Requests (Jellyseerr)', state: 'active' }, { name: 'shoko-server', label: 'Shoko (anime)', state: 'active' }];
        if (failed) r.status.problem = 'nginx rejects its configuration';
        if (outcome === 'needs') {
          r.status.needs = [{ id: 'jellyfin-password', title: 'Your Jellyfin password, once', password: true, steps: ['Requests (Jellyseerr)'],
            text: "wapa-box doesn't keep your Jellyfin password, and this part needs it once to connect things to Jellyfin. Type it below and press Repair again. It's used for this repair only." }];
        }
        Object.assign(r.status, { state: failed ? 'failed' : 'done', finished: new Date().toISOString() });
        r.running = false;
        sys.running = false;
        return;
      }
      const [id, name, state, detail, lines] = s;
      r.log += `\n== ${name} ==\n${lines.map(l => `${l}\n`).join('')}${detail}\n`;
      r.status.steps.push({ id, name, state, detail });
    }, sys.tick);
  }
  // Automatic wapa-box updates: the setting (auto-update.json, through system-trigger.sh) and what
  // autoupdate.sh last did (autoupdate.json): it updated last night, and has just skipped a
  // version whose tests failed. auto.watchCheck false plays a server without a Jellyfin key.
  const auto = { mode: 'nightly', hour: 4, requireChecks: true, watchCheck: true };
  const hoursAgo = n => new Date(Date.now() - n * 3600e3).toISOString();
  const autoStatus = {
    checked: hoursAgo(0.2), result: 'skipped', message: "GitHub's tests failed for 9c1e2f4.", branch: 'main',
    from: '6c6d56d8a3f04d1e9b7f2c1a0e5d4c3b2a190807', to: '9c1e2f4b7a6d5c4e3f2a1b0c9d8e7f6a5b4c3d2e',
    updated: { at: hoursAgo(20), from: '83ea6db1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7', to: '6c6d56d8a3f04d1e9b7f2c1a0e5d4c3b2a190807', subject: 'System updates from the app' },
    bad: null,
    notice: { id: 'auto:checks-failed:9c1e2f4b7a6d5c4e3f2a1b0c9d8e7f6a5b4c3d2e', title: 'wapa-box update skipped',
      text: "GitHub's tests failed for 9c1e2f4 (Player: chapter list), so it isn't installed. It waits for a newer version.", at: hoursAgo(0.2) },
  };
  // What the importer (autoimport.sh) last did with finished downloads that Sonarr and Radarr
  // didn't send: newest first. One failed twice and went in on the third try, so its hash is there
  // three times. Without "checked" the file is missing, as on a server without Automation.
  const imp = (hash, name, outcome, target, reason, hours) => ({ hash: hash.repeat(40), name, outcome, target, reason, at: hoursAgo(hours) });
  const autoImport = {
    checked: hoursAgo(0.1), result: 'ok', message: '1 imported, 1 not recognised.',
    items: [
      imp('A', '[Kitsune] Starfall Courier - 07 (1080p) [8F3A21BC].mkv', 'imported', '/srv/media/anime/Starfall Courier', null, 0.1),
      imp('B', 'holiday-2024-phone-backup', 'not recognised', null, "Sonarr doesn't know a show by this name; Radarr doesn't know a movie by this name", 0.1),
      imp('C', '[Kitsune] Moonlit Relay S01 (BD 1080p)', 'added+imported', '/srv/media/anime/Moonlit Relay', null, 5),
      imp('D', 'The.Drowned.Archive.2021.1080p.BluRay.x264', 'imported', '/srv/media/movies/The Drowned Archive (2021)', null, 26),
      imp('D', 'The.Drowned.Archive.2021.1080p.BluRay.x264', 'failed', null, "Radarr didn't answer", 26.3),
      imp('D', 'The.Drowned.Archive.2021.1080p.BluRay.x264', 'failed', null, "Radarr didn't answer", 26.5),
      imp('E', 'Harbor.Lights.S02.1080p.WEB.x264', 'skipped', '/srv/media/shows/Harbor Lights', 'Sonarr already has these episodes, in the same quality or better', 30),
      imp('F', 'Cold.Signal.2012.720p.BluRay', 'failed', null, "Radarr's import failed: not enough free space on /srv/media (gave up after 3 tries)", 49),
    ],
  };
  // Free space and disk health (diskhealth.sh): an NVMe system drive, a media disk that's nearly
  // full with a few sectors waiting, and a USB disk that hides SMART. Without "checked" the file
  // is missing, as on an older install.
  const GB = 1e9;
  const fsys = (mount, device, fstype, size, used, low = false) =>
    ({ mount, device, fstype, size, used, free: size - used, percent: Math.round(used / size * 1000) / 10, low });
  const disksReport = {
    checked: hoursAgo(0.3), thresholds: { percent: 10, gb: 20 }, smart: true, root: true,
    filesystems: [
      fsys('/', '/dev/nvme0n1p2', 'ext4', 480 * GB, 96 * GB),
      fsys('/boot', '/dev/nvme0n1p1', 'vfat', 1.07 * GB, 0.21 * GB),
      fsys('/srv/media', '/dev/sda1', 'ext4', 8001 * GB, 7562 * GB, true),
      fsys('/srv/backup', '/dev/sdb1', 'exfat', 2000 * GB, 1210 * GB),
    ],
    disks: [
      { key: 'a1', name: 'nvme0n1', path: '/dev/nvme0n1', model: 'Samsung SSD 980 500GB', serial: '****7K3A', size: 500 * GB, rotational: false, transport: 'nvme', state: 'system',
        partitions: [{ name: 'nvme0n1p1', path: '/dev/nvme0n1p1', size: 1.07 * GB, fstype: 'vfat', label: 'EFI', mounts: ['/boot'] },
          { name: 'nvme0n1p2', path: '/dev/nvme0n1p2', size: 498 * GB, fstype: 'ext4', label: 'root', mounts: ['/'] }],
        smart: { available: true, health: 'passed', temperature: 41, powerOnHours: 9120, reallocated: null, pending: null, uncorrectable: null, nvmeUsed: 4, mediaErrors: 0, at: hoursAgo(0.3) } },
      { key: 'b2', name: 'sda', path: '/dev/sda', model: 'WDC WD80EFZZ-68BTXN0', serial: '****2PQR', size: 8001 * GB, rotational: true, transport: 'sata', state: 'in-use',
        partitions: [{ name: 'sda1', path: '/dev/sda1', size: 8001 * GB, fstype: 'ext4', label: 'media', mounts: ['/srv/media'] }],
        smart: { available: true, health: 'passed', temperature: 36, powerOnHours: 27340, reallocated: 0, pending: 8, uncorrectable: 0, nvmeUsed: null, mediaErrors: null, at: hoursAgo(0.3) } },
      { key: 'c3', name: 'sdb', path: '/dev/sdb', model: 'Seagate Expansion', serial: null, size: 2000 * GB, rotational: true, transport: 'usb', state: 'in-use',
        partitions: [{ name: 'sdb1', path: '/dev/sdb1', size: 2000 * GB, fstype: 'exfat', label: 'BACKUP', mounts: ['/srv/backup'] }],
        smart: { available: false, asleep: false, reason: "The disk doesn't report SMART (virtual disks don't)" } },
      // A drive just plugged in: empty (the Drives tab sets it up), and one with films on it.
      { key: '4e1f0a9c2b7d', name: 'sdc', path: '/dev/sdc', model: 'Samsung SSD 990 PRO 2TB', serial: '****91XK', size: 2000 * GB, rotational: false, transport: 'usb', state: 'blank',
        partitions: [], smart: { available: false, asleep: false, reason: "The disk doesn't report SMART (virtual disks don't)" } },
      { key: '9a2c7e01d4b3', name: 'sdd', path: '/dev/sdd', model: 'WD Elements', serial: '****0LMN', size: 1000 * GB, rotational: true, transport: 'usb', state: 'files',
        partitions: [{ name: 'sdd1', path: '/dev/sdd1', size: 1000 * GB, fstype: 'ntfs', label: 'Movies', mounts: [] }],
        smart: { available: false, asleep: false, reason: "The disk doesn't report SMART (virtual disks don't)" } },
    ],
    warnings: [
      { id: 'space:/srv/media', kind: 'space', target: '/srv/media', text: 'Only 439 GB free on /srv/media (5.5% of 8001 GB)', since: hoursAgo(30) },
      { id: 'pending:b2', kind: 'pending', target: 'WDC WD80EFZZ-68BTXN0 (/dev/sda)', text: "WDC WD80EFZZ-68BTXN0 (/dev/sda) has 8 sectors it couldn't read, waiting to be reallocated.", since: hoursAgo(2) },
      { id: 'drive:4e1f0a9c2b7d', kind: 'drive', target: 'Samsung SSD 990 PRO 2TB (/dev/sdc)', text: "Samsung SSD 990 PRO 2TB (/dev/sdc) isn't in use (it's empty). Set it up in Server tools, Drives.", since: hoursAgo(0.3) },
      { id: 'drive:9a2c7e01d4b3', kind: 'drive', target: 'WD Elements (/dev/sdd)', text: "WD Elements (/dev/sdd) isn't in use. Set it up in Server tools, Drives.", since: hoursAgo(0.3) },
    ],
    errors: [],
  };
  const net = { lag: 0, down: false };
  // Accounts (Jellyfin's users) and what each may do with downloads (permissions.json). The
  // signed-in account is 'u'; who.admin and who.downloads say what the server lets it do.
  const day = n => new Date(Date.now() - n * 86400e3).toISOString();
  const pol = (admin, extra = {}) => ({ IsAdministrator: admin, IsDisabled: false, EnableAllFolders: true, EnabledFolders: [], ...extra });
  const accounts = [
    { Id: 'u', Name: 'Test User', LastActivityDate: day(0), Policy: pol(true) },
    { Id: 'b'.repeat(32), Name: 'Ines', LastActivityDate: day(1), Policy: pol(false) },
    { Id: 'c'.repeat(32), Name: 'Kenji', LastActivityDate: day(6), Policy: pol(false, { EnableAllFolders: false, EnabledFolders: ['lib-anime'] }) },
    { Id: 'd'.repeat(32), Name: 'Guest', LastActivityDate: null, Policy: pol(false) },
  ];
  const passwordsSet = [];
  const perms = { default: 'view', users: { ['b'.repeat(32)]: 'manage', ['d'.repeat(32)]: 'none' }, seerr: { ['b'.repeat(32)]: 'none' } };
  const who = { admin: true, downloads: 'manage', seerr: 'jobs' };
  const sysJson = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  function sysFetch(url, opts) {
    if (sys.down) throw new TypeError('Failed to fetch');   // the server is restarting
    if (sys.denied) return new Response('', { status: 403 });
    const method = (opts.method || 'GET').toUpperCase();
    if (url === '/status/system-update.json') return sys.status ? sysJson(sys.status) : new Response('', { status: 404 });
    if (url === '/status/autoupdate.json') return !who.admin ? new Response('', { status: 403 }) : autoStatus.checked ? sysJson(autoStatus) : new Response('', { status: 404 });
    if (url === '/status/autoimport.json') return !who.admin ? new Response('', { status: 403 }) : autoImport.checked ? sysJson(autoImport) : new Response('', { status: 404 });
    if (url === '/status/disks.json' && (() => { try { return localStorage.getItem('mock:noDisks'); } catch { return null; } })()) return new Response('', { status: 404 });
    if (url === '/status/disks.json') return !who.admin ? new Response('', { status: 403 }) : disksReport.checked ? sysJson(disksReport) : new Response('', { status: 404 });
    if (url === '/status/system-update.log') {
      if (!sys.status) return new Response('', { status: 404 });
      const bytes = new TextEncoder().encode(sys.log);
      const from = +(/bytes=(\d+)-/.exec(opts.headers?.Range || '')?.[1] ?? -1);
      if (from < 0) return new Response(bytes, { status: 200, headers: { 'Content-Type': 'text/plain' } });
      if (from >= bytes.length) return new Response('', { status: 416 });
      return new Response(bytes.slice(from), { status: 206, headers: { 'Content-Type': 'text/plain' } });
    }
    const action = `${method} ${url.slice('/status/system/'.length)}`;
    if (!who.admin) return new Response('', { status: 403 });
    if (action === 'GET perms') return sysJson(perms);
    const setSeerr = /^POST perms\/seerr\/([0-9a-f]{32})\/(none|requests|jobs)$/.exec(action);
    if (setSeerr) {
      perms.seerr[setSeerr[1]] = setSeerr[2];
      return sysJson(perms);
    }
    const set = /^POST perms\/([0-9a-f]{32}|default)\/(none|view|manage)$/.exec(action);
    if (set) {
      if (set[1] === 'default') perms.default = set[2]; else perms.users[set[1]] = set[2];
      return sysJson(perms);
    }
    if (action === 'GET state') return sysJson({ running: sys.running, restartNeeded: sys.kernel });
    if (action === 'GET auto') return sysJson(auto);
    const setAuto = /^POST auto\/(off|nightly|asap)\/([0-9]|1[0-9]|2[0-3])\/(checks|nochecks)$/.exec(action);
    if (setAuto) {
      Object.assign(auto, { mode: setAuto[1], hour: Number(setAuto[2]), requireChecks: setAuto[3] === 'checks' });
      return sysJson(auto);
    }
    if (action === 'POST update-wapa') {
      if (sys.running) return sysJson({ error: 'An update is already running.' }, 409);
      sysStart('wapa');
      return sysJson({ started: true }, 202);
    }
    if (action === 'GET repair') {
      const r = sys.repair;
      return sysJson(r.status ? { ...r.status, running: r.running, log: r.log.split('\n').slice(-80).join('\n') } : { state: 'none', running: false, log: '' });
    }
    if (action === 'POST repair') {
      if (sys.running) return sysJson({ error: 'An update or a repair is running. Try again when it is done.' }, 409);
      let login = null;
      if (opts.body) {
        try { login = JSON.parse(opts.body); } catch { return sysJson({ error: 'Send the name and password as JSON, at most 1 KB.' }, 400); }
        if (!/^[A-Za-z0-9._@ -]{1,64}$/.test(login?.user || '')) return sysJson({ error: 'That is not a Jellyfin account name.' }, 400);
        if (!login.password || login.password.length > 128) return sysJson({ error: 'Type the password: at most 128 characters.' }, 400);
      }
      sys.repair.posts.push({ url, body: opts.body || null });
      repairStart(login);
      return sysJson({ started: true }, 202);
    }
    if (action === 'GET health') return sysJson(health());
    if (action === 'POST kiosk') {
      if (!sys.kiosk) return sysJson({ error: 'There is no TV screen set up. sudo ./install.sh --with-kiosk adds one.' }, 409);
      sys.kioskRestarts++;
      sys.kiosk = { running: true };
      return sysJson({ restarting: true }, 202);
    }
    if (action === 'POST gpu') {
      setTimeout(() => { GPU.checked = new Date().toISOString(); }, 1200);
      return sysJson({ started: true }, 202);
    }
    if (action === 'POST update') {
      if (sys.running) return sysJson({ error: 'An update is already running.' }, 409);
      sysStart();
      return sysJson({ started: true }, 202);
    }
    if (action === 'POST check') {
      setTimeout(() => { UPDATES.checked = new Date().toISOString(); }, 1500);
      return sysJson({ started: true }, 202);
    }
    if (action === 'POST restart') {
      if (!sys.kernel) return sysJson({ error: 'Nothing needs a restart.' }, 409);
      setTimeout(() => { sys.down = true; }, 500);
      setTimeout(() => { Object.assign(sys, { down: false, kernel: false }); sys.status.restartNeeded = false; }, 4500);
      return sysJson({ restarting: true }, 202);
    }
    return sysJson({ error: 'Unknown request.' }, 404);
  }

  // ---------- Sign-in service (/auth/) and Quick Connect ----------
  // A pretend auth/wapa-auth.py. Any name and password sign in as Test User, except the password
  // "wrong". The authenticator code is always 123456 (auth.code), and works as often as you like.
  // auth.missing = true plays an older install without the service, answering the way its nginx
  // does: 405 for a POST, the app's own page for a GET. auth.missing = 404 plays any other server.
  const USER = { Id: 'u', Name: 'Test User' };
  const RECOVERY = n => Array.from({ length: n }, (_, k) => `mock-code-${String(k).padStart(4, '0')}-wxyz`);
  const cleanCode = c => String(c ?? '').replace(/[\s-]/g, '').toLowerCase();
  const auth = {
    missing: false,
    code: '123456',
    twofa: { ['b'.repeat(32)]: { recovery: RECOVERY(10) } },   // account id -> { recovery: [codes left] }; Ines has it on
    pending: {},           // account id -> key waiting to be confirmed
    fails: 0,              // wrong passwords and codes in a row; five of them start a wait
    wait: 0,               // seconds every sign-in is told to wait; set it to play slow_down
    revoked: 0,            // sign-ins undone because the code was missing or wrong
    exempt: {},            // account id -> true: may sign in from outside without two-factor
    super: {},             // account id -> true: a super admin (server tools from outside)
    remoteLeft: 0,         // seconds the signed-in account's server tools stay open from outside
    links: {},             // account id -> { token, expires }: one-time setup links still out
    keyMissing: false,     // true plays a server without the Jellyfin API key setup links need
    // The signed-in account's AniList link (the preview has one account's worth).
    anilist: { clientId: '12345', name: 'test_user', on: true,
      last: { at: Math.floor(Date.now() / 1000) - 3 * 3600, ok: true, text: 'Starfall Courier: episode 4, watching' } },
    // Switches two-factor on for an account (default: the signed-in one) and returns its recovery codes.
    enable(id = 'u') { auth.twofa[id] = { recovery: RECOVERY(10) }; return [...auth.twofa[id].recovery]; },
  };
  const authFail = (status, error, more = {}) => sysJson({ error, ...more }, status);
  // Casting (cast.js): the sign-in service's cast links, and the TV below (Google's Cast SDK's
  // stand-in). home: false plays a visit from outside the home network.
  const castMock = { home: true, links: {}, revoked: [], loads: [], seeks: [], tracks: [], volumes: [], devices: [], requests: 0, ended: 0 };
  // The watch-progress reports Jellyfin got (Sessions/Playing, /Progress, /Stopped), oldest first.
  const reports = [];
  // True when the code is the account's code or an unused recovery code, which is used up.
  function authCheck(id, code) {
    const c = cleanCode(code);
    if (c === auth.code) return true;
    const left = auth.twofa[id]?.recovery || [];
    const hit = left.findIndex(r => cleanCode(r) === c);
    if (hit < 0) return false;
    left.splice(hit, 1);
    return true;
  }
  function authFetch(url, opts) {
    const method = (opts.method || 'GET').toUpperCase();
    if (auth.missing === 404) return new Response('', { status: 404 });
    if (auth.missing) {
      return method === 'GET'
        ? new Response('<!doctype html><title>wapa-box</title>', { status: 200, headers: { 'Content-Type': 'text/html' } })
        : new Response('<html><body>405 Not Allowed</body></html>', { status: 405, headers: { 'Content-Type': 'text/html' } });
    }
    const path = `${method} ${url.slice('/auth/'.length)}`;
    let sent = {};
    try { sent = opts.body ? JSON.parse(opts.body) : {}; } catch { return authFail(400, 'bad_request'); }
    const slow = () => (auth.wait || auth.fails >= 5 ? authFail(429, 'slow_down', { retryAfter: auth.wait || 300 }) : null);
    // One-time setup links need no sign-in. Any password of ten or more characters, and auth.code.
    if (path === 'POST setup/start' || path === 'POST setup/finish') {
      if (auth.keyMissing) return authFail(503, 'setup_unavailable');
      const id = Object.keys(auth.links).find(k => auth.links[k].token === sent.Token && auth.links[k].expires > Date.now() / 1000);
      if (!id) return authFail(404, 'bad_link');
      const name = accounts.find(a => a.Id === id)?.Name || '';
      const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
      if (path === 'POST setup/start') return sysJson({ name, secret, uri: `otpauth://totp/wapa-box:${encodeURIComponent(name)}?secret=${secret}&issuer=wapa-box` });
      if (typeof sent.Pw !== 'string' || sent.Pw.length < 10) return authFail(400, 'weak_password', { minLength: 10 });
      if (cleanCode(sent.Code) !== auth.code) return authFail(403, 'bad_code');
      delete auth.links[id];
      passwordsSet.push(id);
      return sysJson({ name, recoveryCodes: auth.enable(id) });
    }
    if (path === 'POST login') {
      if (slow()) return slow();
      if (typeof sent.Username !== 'string' || typeof sent.Pw !== 'string') return authFail(400, 'bad_request');
      if (sent.Pw === 'wrong') { auth.fails++; return authFail(401, 'bad_login'); }
      if (auth.twofa.u) {
        if (!sent.Code) { auth.revoked++; return authFail(401, 'code_required'); }
        if (!authCheck('u', sent.Code)) { auth.fails++; auth.revoked++; return authFail(401, 'bad_code'); }
      }
      auth.fails = 0;
      return sysJson({ AccessToken: 't', User: { ...USER }, SessionInfo: { Id: 'mock-session' } });
    }
    // Cast links: where they're loaded from (this preview), and whether this is at home.
    if (path === 'GET cast') return sysJson({ home: castMock.home, base: location.origin });
    if (!/Token="t"/.test(opts.headers?.Authorization || '')) return authFail(401, 'unauthorized');
    if (path === 'POST cast/new') {
      if (typeof sent.ItemId !== 'string' || !items[sent.ItemId]) return authFail(404, 'not_found');
      const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
      castMock.links[id] = sent.ItemId;
      return sysJson({ id, expires: Math.floor(Date.now() / 1000) + 4 * 3600, base: location.origin, home: castMock.home });
    }
    if (path === 'POST cast/revoke') {
      if (sent.Id) delete castMock.links[sent.Id]; else castMock.links = {};
      castMock.revoked.push(sent.Id || 'all');
      return new Response(null, { status: 204 });
    }
    if (path === 'GET 2fa') return sysJson({ enabled: !!auth.twofa.u, recoveryLeft: auth.twofa.u?.recovery.length || 0, admin: who.admin });
    if (path === 'POST 2fa/setup') {
      // With it on already, a new key needs the current code first.
      if (auth.twofa.u) {
        if (!sent.Code) return authFail(403, 'code_required');
        if (slow()) return slow();
        if (!authCheck('u', sent.Code)) { auth.fails++; return authFail(403, 'bad_code'); }
      }
      auth.pending.u = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
      return sysJson({ secret: auth.pending.u, uri: `otpauth://totp/wapa-box:${encodeURIComponent(USER.Name)}?secret=${auth.pending.u}&issuer=wapa-box` });
    }
    if (path === 'POST 2fa/enable' || path === 'POST 2fa/disable') {
      if (slow()) return slow();
      if (path === 'POST 2fa/enable') {
        if (!auth.pending.u) return authFail(409, 'no_setup');
        if (cleanCode(sent.Code) !== auth.code) { auth.fails++; return authFail(403, 'bad_code'); }
        delete auth.pending.u;
        return sysJson({ recoveryCodes: auth.enable('u') });
      }
      if (!auth.twofa.u || !authCheck('u', sent.Code)) { auth.fails++; return authFail(403, 'bad_code'); }
      delete auth.twofa.u;
      return new Response(null, { status: 204 });
    }
    if (path === 'GET 2fa/users') {
      if (!who.admin) return authFail(403, 'forbidden');
      const setupLinks = Object.fromEntries(Object.entries(auth.links).map(([id, l]) => [id, l.expires]));
      return sysJson({ users: Object.keys(auth.twofa), exempt: Object.keys(auth.exempt), super: Object.keys(auth.super), setupLinks, setupAvailable: !auth.keyMissing });
    }
    // Super admins, and the server tools from outside (castMock.home: false plays being away).
    if (path === 'GET remote') {
      return sysJson({ home: castMock.home, admin: who.admin, super: who.admin && !!auth.super.u, twofactor: !!auth.twofa.u,
        anySuper: Object.keys(auth.super).length > 0, left: who.admin && auth.super.u ? auth.remoteLeft : 0 });
    }
    if (path === 'POST remote/unlock') {
      if (slow()) return slow();
      if (!who.admin || !auth.super.u) return authFail(403, 'not_super');
      if (!auth.twofa.u) return authFail(403, 'twofactor_off');
      if (sent.Pw === 'wrong') { auth.fails++; return authFail(401, 'bad_login'); }
      if (!authCheck('u', sent.Code)) { auth.fails++; return authFail(403, 'bad_code'); }
      auth.remoteLeft = 1200;
      return sysJson({ left: 1200 });
    }
    if (path === 'POST remote/lock') { auth.remoteLeft = 0; return new Response(null, { status: 204 }); }
    const named = /^POST (2fa\/exempt|setup\/new|setup\/cancel|super)\/([0-9a-f]{32}|u)$/.exec(path);
    if (named) {
      if (!who.admin) return authFail(403, 'forbidden');
      const [, what, id] = named;
      const account = accounts.find(a => a.Id === id);
      if (what === '2fa/exempt') {
        if (typeof sent.Exempt !== 'boolean') return authFail(400, 'bad_request');
        if (sent.Exempt && !account) return authFail(404, 'not_found');
        if (sent.Exempt && account.Policy.IsAdministrator) return authFail(409, 'admin_account');
        if (sent.Exempt) auth.exempt[id] = true; else delete auth.exempt[id];
        return sysJson({ exempt: sent.Exempt });
      }
      if (what === 'super') {
        if (typeof sent.On !== 'boolean') return authFail(400, 'bad_request');
        if (!castMock.home) return authFail(403, 'home_only');
        if (Object.keys(auth.super).length && !auth.super.u) return authFail(403, 'not_super');
        if (sent.On && !account && id !== 'u') return authFail(404, 'not_found');
        if (sent.On && account && !account.Policy.IsAdministrator) return authFail(409, 'not_admin');
        if (sent.On) auth.super[id] = true; else delete auth.super[id];
        return sysJson({ super: sent.On });
      }
      if (what === 'setup/cancel') { delete auth.links[id]; return new Response(null, { status: 204 }); }
      if (auth.keyMissing) return authFail(503, 'setup_unavailable');
      if (!account) return authFail(404, 'not_found');
      const token = `mock-setup-${id}`.padEnd(43, 'x').slice(0, 43);
      auth.links[id] = { token, expires: Math.floor(Date.now() / 1000) + 48 * 3600 };
      return sysJson({ token, expires: auth.links[id].expires });
    }
    // AniList: linked to start with, so Settings shows the whole section. Any pasted code of 20
    // or more letters links again, except one with "bad" in it; auth.anilist.clientId = '' plays
    // a server whose wizard wasn't given an AniList client.
    const al = auth.anilist;
    const alStatus = () => sysJson({ clientId: al.clientId, linked: !!al.name, name: al.name, on: al.on, last: al.last });
    if (path === 'GET anilist') return alStatus();
    // What the Airing page marks FOL (airing.lists, or airing.following as the whole answer).
    if (path === 'GET anilist/following') {
      if (airing.following) return sysJson(airing.following.error ? { error: airing.following.error } : airing.following, airing.following.status || 200);
      return sysJson(al.name ? { linked: true, ...airing.lists } : { linked: false });
    }
    if (path === 'POST anilist/link') {
      if (typeof sent.Token !== 'string' || sent.Token.length < 20 || /bad/.test(sent.Token)) return authFail(400, 'bad_token');
      Object.assign(al, { name: 'test_user', on: true, last: null });
      return alStatus();
    }
    if (path === 'POST anilist/unlink') { al.name = ''; al.last = null; return new Response(null, { status: 204 }); }
    if (path === 'POST anilist/enable') {
      if (!al.name) return authFail(409, 'not_linked');
      al.on = sent.On === true;
      return alStatus();
    }
    if (path === 'POST anilist/watched') {
      if (!al.name || !al.on) return sysJson({ result: al.name ? 'off' : 'not_linked' });
      al.last = { at: Math.floor(Date.now() / 1000), ok: true, text: 'Starfall Courier: episode 5, watching' };
      return sysJson({ result: 'saved' });
    }
    const reset = /^POST 2fa\/reset\/([0-9a-f]{32}|u)$/.exec(path);
    if (reset) {
      if (!who.admin || reset[1] === 'u') return authFail(403, 'forbidden');   // not your own: that takes a code
      delete auth.twofa[reset[1]];    // 204 whether or not it was on, like the service
      return new Response(null, { status: 204 });
    }
    return authFail(404, 'not_found');
  }

  // Jellyfin's Quick Connect. The waiting codes are kept in localStorage, so a second tab of the
  // preview can approve what the first one shows, the way a phone approves a TV.
  const QC_KEY = 'mockQuickConnect';
  const qc = {
    enabled: true,
    list() { try { return JSON.parse(localStorage.getItem(QC_KEY)) || []; } catch { return []; } },
    save(list) { localStorage.setItem(QC_KEY, JSON.stringify(list)); },
    // Approves a waiting code, as a signed-in device would. False when nothing waits with it.
    approve(code) {
      const list = qc.list();
      const hit = list.find(r => r.Code === String(code) && !r.Authenticated);
      if (hit) { hit.Authenticated = true; qc.save(list); }
      return !!hit;
    },
    // Drops every waiting code, as Jellyfin does after ten minutes.
    expire() { qc.save([]); },
  };
  function qcFetch(method, u, sent, opts) {
    const path = `${method} ${u.pathname}`;
    const off = () => new Response('Quick connect is disabled', { status: 401 });
    if (path === 'GET /QuickConnect/Enabled') return sysJson(qc.enabled);
    if (path === 'POST /QuickConnect/Initiate') {
      if (!qc.enabled) return off();
      // Jellyfin ties the code to the device in the sign-in header and fails without one.
      if (!/^MediaBrowser .*DeviceId="[^"]+"/.test(opts.headers?.Authorization || '')) return new Response('', { status: 500 });
      const one = { Secret: Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join(''),
        Code: String(100000 + Math.floor(Math.random() * 900000)), Authenticated: false, DateAdded: new Date().toISOString() };
      qc.save([...qc.list(), one]);
      return sysJson(one);
    }
    if (path === 'GET /QuickConnect/Connect') {
      if (!qc.enabled) return off();
      const one = qc.list().find(r => r.Secret === u.searchParams.get('secret'));
      return one ? sysJson(one) : new Response('Unknown secret', { status: 404 });
    }
    if (path === 'POST /QuickConnect/Authorize') {
      if (!/Token="t"/.test(opts.headers?.Authorization || '') || !qc.enabled) return off();
      return qc.approve(u.searchParams.get('code')) ? sysJson(true) : new Response('', { status: 404 });
    }
    if (path === 'POST /Users/AuthenticateWithQuickConnect') {
      const list = qc.list();
      const one = list.find(r => r.Secret === sent.Secret && r.Authenticated);
      if (!one) return new Response('', { status: 401 });
      qc.save(list.filter(r => r !== one));
      return sysJson({ AccessToken: 't', User: { ...USER } });
    }
    return null;
  }

  // Nyaa search through the server (nginx.conf, /nyaa/rss): Nyaa's search feed for a few made-up
  // releases of Lowlight, the preview's anime. Like nginx, it refuses what the app never sends,
  // lets only accounts that may manage downloads search, and keeps each answer (X-Cache-Status).
  const nyaa = { calls: 0, asked: [], kept: new Set(), down: false };
  const NYAA_RELEASES = [
    ['[Lantern] Lowlight - 05 (1080p) [3F2A9C1B].mkv', '1_2', '1.4 GiB', 812, 40, 5321, 2, true],
    ['[Lantern] Lowlight - 05 (720p) [77AB01C2].mkv', '1_2', '702.3 MiB', 233, 8, 1904, 2, true],
    ['[NightOwl] Lowlight S01 01-12 [1080p HEVC 10bit] (Batch)', '1_2', '9.8 GiB', 154, 22, 880, 20, false],
    ['[Kumo] Lowlight - 04v2 [1080p][Dual Audio]', '1_2', '1.3 GiB', 12, 3, 150, 9, false, true],
    ['Lowlight.S01E03.1080p.WEB.H264-GRP', '1_2', '1.1 GiB', 0, 1, 64, 15, false],
    ['[Kaze-Raws] Lowlight - 05 (BS11 1920x1080 x264 AAC).mp4', '1_4', '2.1 GiB', 64, 5, 402, 2, false],
    ['[Hikari] Lowlight - 05 [VOSTFR][1080p]', '1_3', '1.4 GiB', 30, 2, 110, 1, false],
  ];
  const xmlText = s => String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  function nyaaFetch(url) {
    const p = new URL(url, location.origin).searchParams;
    const rawQ = /[?&]q=([^&]*)/.exec(url)?.[1] || '';   // as sent, before decoding
    if (!/^[A-Za-z0-9%._~*'()!+-]{1,900}$/.test(rawQ) || !/^1_[0-4]$/.test(p.get('c') || '') || !/^[0-2]$/.test(p.get('f') || '')) return new Response('', { status: 400 });
    if (who.downloads !== 'manage') return new Response('', { status: 403 });
    if (nyaa.down) return new Response('', { status: 503 });
    const key = `${p.get('q')}|${p.get('c')}|${p.get('f')}`;
    const hit = nyaa.kept.has(key);
    if (!hit) { nyaa.calls++; nyaa.kept.add(key); }
    nyaa.asked.push(key);
    const words = p.get('q').toLowerCase().split(/\s+/).filter(Boolean);
    const items = NYAA_RELEASES.map(([title, cat, size, se, le, dl, days, trusted, remake = false], k) => ({ title, cat, size, se, le, dl, days, trusted, remake, k }))
      .filter(r => words.every(w => r.title.toLowerCase().includes(w)))
      .filter(r => p.get('c') === '1_0' || r.cat === p.get('c'))
      .filter(r => p.get('f') !== '2' || r.trusted)
      .filter(r => p.get('f') !== '1' || !r.remake);
    const id = r => 1900000 + r.k;
    const body = `<?xml version="1.0" encoding="UTF-8"?>
<rss xmlns:atom="http://www.w3.org/2005/Atom" xmlns:nyaa="https://nyaa.si/xmlns/nyaa" version="2.0">
  <channel>
    <title>Nyaa - "${xmlText(p.get('q'))}" - Torrent File RSS</title>
    <description>RSS Feed for "${xmlText(p.get('q'))}"</description>
    <link>https://nyaa.si/</link>
    <atom:link href="https://nyaa.si/?page=rss" rel="self" type="application/rss+xml" />${items.map(r => `
    <item>
      <title>${xmlText(r.title)}</title>
      <link>https://nyaa.si/download/${id(r)}.torrent</link>
      <guid isPermaLink="true">https://nyaa.si/view/${id(r)}</guid>
      <pubDate>${new Date(Date.now() - r.days * 86400e3).toUTCString().replace('GMT', '-0000')}</pubDate>
      <nyaa:seeders>${r.se}</nyaa:seeders>
      <nyaa:leechers>${r.le}</nyaa:leechers>
      <nyaa:downloads>${r.dl}</nyaa:downloads>
      <nyaa:infoHash>${(r.k + 1).toString(16).padStart(2, '0').repeat(20)}</nyaa:infoHash>
      <nyaa:categoryId>${r.cat}</nyaa:categoryId>
      <nyaa:category>${{ '1_2': 'Anime - English-translated', '1_3': 'Anime - Non-English-translated', '1_4': 'Anime - Raw' }[r.cat]}</nyaa:category>
      <nyaa:size>${r.size}</nyaa:size>
      <nyaa:comments>0</nyaa:comments>
      <nyaa:trusted>${r.trusted ? 'Yes' : 'No'}</nyaa:trusted>
      <nyaa:remake>${r.remake ? 'Yes' : 'No'}</nyaa:remake>
      <description><![CDATA[<a href="https://nyaa.si/view/${id(r)}">#${id(r)} | ${xmlText(r.title)}</a> | ${r.size}]]></description>
    </item>`).join('')}
  </channel>
</rss>`;
    return new Response(body, { status: 200, headers: { 'Content-Type': 'application/xml; charset=utf-8', 'X-Cache-Status': hit ? 'HIT' : 'MISS' } });
  }

  // SeaDex through the server (nginx.conf, /seadex/entries): Lowlight's entry, trimmed to the
  // fields nginx asks for. Its best release is NightOwl's batch (matched by info hash), the
  // alternative Lantern's 1080p episode (matched by its Nyaa page only), and one release on a
  // private tracker, which the app leaves out. Managers only, like nginx; calls counts the asks.
  const seadex = { calls: 0, down: false };
  const SEADEX_ENTRIES = {
    170001: {
      alID: 170001, incomplete: false,
      notes: 'NightOwl is the BD encode with fixed signs.\nLantern is the web release: fine if you can\'t wait for the batch.',
      expand: { trs: [
        { releaseGroup: 'NightOwl', infoHash: '03'.repeat(20), isBest: true, url: 'https://nyaa.si/view/1900002', dualAudio: true, tags: ['Batch'], tracker: 'Nyaa' },
        { releaseGroup: 'Lantern', infoHash: 'ff'.repeat(20), isBest: false, url: 'https://nyaa.si/view/1900000', dualAudio: false, tags: [], tracker: 'Nyaa' },
        { releaseGroup: 'NightOwl', infoHash: '<redacted>', isBest: true, url: '/torrents.php?id=1&torrentid=2', dualAudio: true, tags: [], tracker: 'AB' },
      ] },
    },
  };
  function seadexFetch(url) {
    const al = new URL(url, location.origin).searchParams.get('al') || '';
    if (!/^[1-9][0-9]{0,8}$/.test(al)) return new Response('', { status: 400 });
    if (who.downloads !== 'manage') return new Response('', { status: 403 });
    if (seadex.down) return new Response('', { status: 502 });
    seadex.calls++;
    const items = SEADEX_ENTRIES[al] ? [SEADEX_ENTRIES[al]] : [];
    return sysJson({ page: 1, perPage: 30, totalItems: items.length, totalPages: 1, items });
  }

  // The Airing page through the server (airing.py, nginx.conf /airing/): a made-up week of airing
  // anime, the same every week (each show one episode further on), from the Monday the app asks
  // for. Lowlight (in the library) airs Wednesdays at 20:30 with auto-download on; Paper Lantern
  // Days has auto-download on too, and what aired of it is marked as grabbed. airing.following is
  // what the account's AniList lists (CURRENT and PLANNING). Like nginx and airing.py: any
  // signed-in account sees the week, only accounts that may add downloads see or set the rules,
  // and covers come from /airing/cover/. airing.down plays AniList not answering (502),
  // airing.busy a 503, airing.stale an old copy; airing.calls counts the weeks asked for.
  const airing = {
    calls: 0, asked: [], covers: 0, down: false, busy: false, stale: false, following: null,
    lists: { current: [170001, 170101, 170107, 170109], planning: [170777, 170111, 170114] },
    rules: {
      170001: { on: true, query: 'Lowlight', groups: ['Lantern'], seadex: false, resolution: '1080p', subs: 'en', from: 1, title: 'Lowlight', item: '' },
      170777: { on: true, query: 'Chouchin no Hibi', groups: [], seadex: false, resolution: '1080p', subs: 'en', from: 1, title: 'Paper Lantern Days', item: '' },
    },
    last: { at: Math.floor(Date.now() / 1000) - 4 * 60, ok: true, text: 'Searched 1 show, grabbed 1 episode.', searched: 1, grabbed: 1, errors: [] },
  };
  const AIRING_WEEK0 = new Date(2026, 10, 30);   // Monday 30 November 2026: the week the episode numbers below are for
  // [day (0 Monday), time, AniList id, romaji, english, native, episode that week, format, colour, aired only that week]
  const AIRING_SHOWS = [
    [0, '17:00', 170101, 'Hoshizora Haitatsunin', 'Starfall Courier', '星空配達人', 9, 'TV', '#e4a15d'],
    [0, '23:30', 170102, 'Kanetsugu no Niwa', null, '兼続の庭', 21, 'TV', '#5d8ae4'],
    [1, '01:00', 170103, 'Tetsu no Uta', 'Iron Ballad', '鉄の詩', 8, 'TV', '#8a8a8a'],
    [1, '22:00', 170777, 'Chouchin no Hibi', 'Paper Lantern Days', '提灯の日々', 10, 'TV', '#e45d5d'],
    [2, '00:30', 170104, 'Mizu no Kioku', 'Memory of Water', '水の記憶', 3, 'TV', '#5de4c7'],
    [2, '15:00', 170105, 'Mahou Shoujo Retrograde', 'Magical Girl Retrograde', '魔法少女レトログレード', 1, 'TV', '#e45dbf'],
    [2, '17:30', 170106, 'Kumo no Ue: Tokubetsu-hen', 'Above the Clouds: Special', '雲の上 特別編', 1, 'SPECIAL', '#a0c4e4', true],
    [2, '20:30', 170001, 'Lowlight', 'Lowlight', 'ロウライト', 6, 'TV', '#3b3b6d'],
    [2, '23:00', 170107, 'Ginga Shokudou', 'Galaxy Diner', '銀河食堂', 12, 'TV', '#e4d35d'],
    [3, '18:00', 170108, 'Ashita no Kaze', null, '明日の風', 5, 'TV', '#7de45d'],
    [3, '22:30', 170109, 'Neon Requiem', 'Neon Requiem', 'ネオン・レクイエム', 7, 'TV', '#b05de4'],
    [4, '21:00', 170110, 'Sorairo Postman', 'Sky-Blue Postman', '空色ポストマン', 11, 'TV', '#5db8e4'],
    [4, '23:45', 170111, 'Kitsune Bakery', 'Kitsune Bakery', 'きつねベーカリー', 4, 'TV', '#e4935d'],
    [5, '09:30', 170112, 'Robo Kids Go!', null, 'ロボキッズ・ゴー！', 34, 'TV', '#5de48a'],
    [5, '17:00', 170113, 'Shiro to Kuro', 'White and Black', '白と黒', 9, 'TV', '#cccccc'],
    [6, '16:30', 170114, 'Hakobune', 'The Ark', '方舟', 2, 'TV', '#6d8a3b'],
    [6, '22:00', 170115, 'Yoru no Toshokan', 'Night Library', '夜の図書館', 6, 'TV', '#3b6d6d'],
  ];
  const airingSet = (from, n) => { const d = new Date(from); d.setDate(d.getDate() + n); return d; };
  // Every episode that airs in the week starting at the Monday `monday` (a Date, local midnight).
  function airingEpisodes(monday) {
    const weeks = Math.round((monday - AIRING_WEEK0) / (7 * 86400e3));
    const now = Date.now() / 1000;
    return AIRING_SHOWS.flatMap(([day, time, id, romaji, english, native, ep, format, color, once]) => {
      const episode = once ? ep : ep + weeks;
      if (episode < 1 || (once && weeks)) return [];
      const d = airingSet(monday, day);
      const [h, m] = time.split(':');
      d.setHours(+h, +m, 0, 0);
      const at = Math.floor(d / 1000);
      const auto = !!airing.rules[id]?.on;
      return [{ id: id * 1000 + episode, at, episode, auto, grabbed: auto && at < now - 3600,
        media: { id, mal: null, romaji, english, native, cover: id === 170001 ? '' : `/airing/cover/medium/bx${id}-mock.jpg`,
          color, episodes: format === 'SPECIAL' ? 1 : 12 * Math.ceil(Math.max(episode, 1) / 12), format, country: 'JP' } }];
    });
  }
  // A show's latest aired and next episode, from the weeks around now.
  function airingShow(id) {
    const now = Date.now() / 1000;
    const monday = airingSet(new Date(new Date().setHours(0, 0, 0, 0)), -((new Date().getDay() + 6) % 7));
    const eps = [-1, 0, 1].flatMap(n => airingEpisodes(airingSet(monday, n * 7))).filter(e => e.media.id === id);
    const aired = eps.filter(e => e.at <= now).at(-1);
    const next = eps.find(e => e.at > now);
    return { title: aired?.media.romaji || next?.media.romaji || `AniList ${id}`, episodes: (aired || next)?.media.episodes ?? null,
      status: next ? 'RELEASING' : 'FINISHED', latest: aired?.episode ?? 0, latestAt: aired?.at ?? null,
      next: next ? { episode: next.episode, at: next.at } : null };
  }
  const airingGrabs = () => Object.keys(airing.rules).map(Number).flatMap(id => {
    const s = airingShow(id);
    if (!s.latest || !s.latestAt || s.latestAt > Date.now() / 1000 - 3600) return [];
    const name = id === 170001 ? `[Lantern] Lowlight - ${String(s.latest).padStart(2, '0')} (1080p) [3F2A9C1B].mkv`
      : `[SubsPlease] ${s.title} - ${String(s.latest).padStart(2, '0')} (1080p) [0C4E21AA].mkv`;
    return [{ media: id, episode: s.latest, name, hash: (id % 256).toString(16).padStart(2, '0').repeat(20), at: s.latestAt + 40 * 60 }];
  }).sort((a, b) => b.at - a.at);
  function airingShowAnswer(id) {
    const s = airingShow(id);
    const rule = airing.rules[id] || null;
    return { id, rule, media: s.latest || s.next ? { title: s.title, episodes: s.episodes, status: s.status, latest: s.latest, next: s.next } : null,
      waiting: [], next: null, searched: null, note: null, missed: [], anilist: '',
      grabs: airingGrabs().filter(g => g.media === id), last: airing.last };
  }
  function airingCover(id) {
    const n = id % 8;
    const [a, b] = C[n];
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 230 325"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient></defs>
      <rect width="230" height="325" fill="url(#g)"/><circle cx="${70 + n * 12}" cy="120" r="${50 + n * 4}" fill="#fff" opacity=".2"/></svg>`;
  }
  function airingFetch(url, opts) {
    const method = (opts.method || 'GET').toUpperCase();
    const h = opts.headers || {};
    if (!(h instanceof Headers ? h.get('Authorization') : h.Authorization)) return new Response('', { status: 401 });
    const u = new URL(url, location.origin);
    const cover = /^\/airing\/cover\/(?:medium|large)\/bx(\d+)-[A-Za-z0-9_-]+\.(?:jpg|png)$/.exec(u.pathname);
    if (cover) {
      if (method !== 'GET') return new Response('', { status: 403 });
      airing.covers++;
      return new Response(airingCover(+cover[1]), { status: 200, headers: { 'Content-Type': 'image/svg+xml' } });
    }
    if (u.pathname === '/airing/week') {
      const from = u.searchParams.get('from') || '';
      if (method !== 'GET' || !/^[0-9]{1,12}$/.test(from)) return new Response('', { status: 400 });
      const t = Math.floor(Date.now() / 1000);
      if (+from % 900 || +from < t - 15 * 86400 || +from > t + 8 * 86400) return sysJson({ error: 'from: a quarter hour, at most 15 days back and 8 ahead' }, 400);
      airing.calls++;
      airing.asked.push(+from);
      if (airing.down) return sysJson({ error: "AniList isn't answering" }, 502);
      if (airing.busy) return sysJson({ error: 'AniList asked the server to slow down' }, 503);
      const monday = new Date(+from * 1000);
      return sysJson({ from: +from, to: +from + 7 * 86400 + 3600, at: t - (airing.stale ? 2 * 3600 : 5 * 60), stale: airing.stale, entries: airingEpisodes(monday) });
    }
    const rules = /^\/airing\/rules(?:\/([1-9][0-9]{0,8}))?$/.exec(u.pathname);
    if (!rules) return new Response('', { status: 404 });
    if (who.downloads !== 'manage' && who.downloads !== 'admin') return sysJson({ error: "this account can't add downloads" }, 403);
    if (!rules[1]) {
      if (method !== 'GET') return new Response('', { status: 405 });
      const list = Object.entries(airing.rules).map(([id, r]) => ({ id: +id, ...r })).sort((a, b) => a.title.localeCompare(b.title));
      return sysJson({ rules: list, grabs: airingGrabs(), last: airing.last });
    }
    const id = +rules[1];
    if (method === 'GET') return sysJson(airingShowAnswer(id));
    if (method === 'DELETE') { delete airing.rules[id]; return new Response(null, { status: 204 }); }
    if (method !== 'PUT') return new Response('', { status: 405 });
    let r;
    try { r = JSON.parse(opts.body || ''); } catch { return sysJson({ error: 'rules: JSON' }, 400); }
    const bad = why => sysJson({ error: why }, 400);
    if (typeof r?.on !== 'boolean') return bad('on: true or false');
    const query = typeof r.query === 'string' ? r.query.trim().replace(/\s+/g, ' ') : '';
    if (!/^[\p{L}\p{N}_][\p{L}\p{N}_ .,'!?&:+-]{0,99}$/u.test(query)) return bad('query: the words to search Nyaa for (letters, digits and spaces, 100 at most)');
    const groups = Array.isArray(r.groups) ? r.groups : null;
    if (!groups || groups.length > 5 || !groups.every(g => typeof g === 'string' && /^[\p{L}\p{N}_][\p{L}\p{N}_ .&+!'()-]{0,39}$/u.test(g))
      || new Set(groups.map(g => g.toLowerCase())).size !== groups.length) return bad("groups: release groups' names, each once");
    if (!['', '2160p', '1080p', '720p', '480p'].includes(r.resolution ?? '')) return bad('resolution: "", 2160p, 1080p, 720p or 480p');
    if (!['en', 'raw'].includes(r.subs ?? 'en')) return bad('subs: en or raw');
    if (!Number.isInteger(r.from ?? 1) || (r.from ?? 1) < 1 || (r.from ?? 1) > 9999) return bad('from: an episode number, 1 to 9999');
    airing.rules[id] = { on: r.on, query, groups, seadex: r.seadex === true, resolution: r.resolution ?? '', subs: r.subs ?? 'en',
      from: r.from ?? 1, title: String(r.title || airing.rules[id]?.title || '').slice(0, 200), item: r.item || airing.rules[id]?.item || '' };
    return sysJson(airingShowAnswer(id));
  }

  // trace.moe through the server (nginx.conf, /trace/search): a picture (POST, image/*, 2 MB at
  // most) gets the same few matches: Lowlight (in the library), a show that isn't, and an adult
  // title the app hides. trace.fail plays an error status (402 with trace.said, 429...).
  const trace = { calls: 0, sizes: [], types: [], used: 3, fail: 0, said: '' };
  const TRACE_ANSWER = [
    { anilist: { id: 170001, idMal: 1, title: { native: 'ロウライト', romaji: 'Lowlight', english: 'Lowlight' }, isAdult: false },
      filename: 'Lowlight - 05.mkv', episode: 5, from: 734.21, at: 735.5, to: 737.92, similarity: 0.9623 },
    { anilist: { id: 170777, idMal: 2, title: { native: '提灯の日々', romaji: 'Chouchin no Hibi', english: 'Paper Lantern Days' }, isAdult: false },
      filename: 'Paper Lantern Days 03.mkv', episode: 3, from: 3725, at: 3726, to: 3729, similarity: 0.8712 },
    { anilist: { id: 9, idMal: 9, title: { native: null, romaji: 'Hidden', english: null }, isAdult: true },
      filename: 'x.mkv', episode: 1, from: 1, at: 1, to: 2, similarity: 0.85 },
  ];
  async function traceFetch(opts) {
    if ((opts.method || 'GET').toUpperCase() !== 'POST') return new Response('', { status: 403 });
    const type = (opts.headers?.['Content-Type'] || '').toLowerCase();
    if (!/^image\/(jpeg|png|webp)$/.test(type)) return new Response('', { status: 415 });
    const size = opts.body?.size ?? 0;
    if (size > 2 * 1024 * 1024) return new Response('', { status: 413 });
    trace.calls++;
    trace.sizes.push(size);
    trace.types.push(type);
    if (trace.fail) return new Response(JSON.stringify({ error: trace.said }), { status: trace.fail, headers: { 'Content-Type': 'application/json' } });
    trace.used++;
    return sysJson({ frameCount: 1, error: '', quota: 100, quotaUsed: trace.used, result: TRACE_ANSWER });
  }

  // ---------- Server tools (system-trigger.sh's /tools, behind nginx's /_admin_tools) ----------
  // Only for an admin with two-factor on (auth.twofa.u), like the sign-in service's answer.
  // tools.away = true plays a visit from outside the home network (nginx's 404).
  const pk = (name, version, explicit, prot = false) => ({ name, version, explicit, protected: prot });
  const tools = {
    away: false,
    installed: [pk('base', '3-2', true, true), pk('linux', '6.12.4.arch1-1', true, true), pk('nginx', '1.26.2-1', true, true),
      pk('jellyfin-server', '10.10.3-1', true, true), pk('htop', '3.3.0-3', true), pk('ncdu', '2.7-1', true),
      pk('libnl', '3.11.0-1', false), pk('lua', '5.4.7-1', false)],
    orphans: [{ name: 'lua', version: '5.4.7-1' }],
    repo: [['extra', 'htop', '3.3.0-3', 'Interactive process viewer'], ['extra', 'btop', '1.4.0-1', 'A monitor of system resources'],
      ['extra', 'ncdu', '2.7-1', 'Disk usage analyzer with an ncurses interface'], ['extra', 'nginx', '1.26.2-1', 'Lightweight HTTP server'],
      ['extra', 'iotop', '0.6-12', 'View I/O usage of processes']],
    job: { state: 'none', log: '' },
    log: [],
    tick: 400,
  };
  const toolsNote = (action, target, result) => tools.log.unshift({ at: new Date().toISOString(), by: USER.Name, action, target, result });
  function toolsRun(action, target, work) {
    if (tools.job.state === 'running') return sysJson({ error: 'Another server tool action is running. Wait for it to finish.' }, 409);
    const id = `${Math.floor(Date.now() / 1000)}-${tools.log.length}`;
    tools.job = { id, action, target, by: USER.Name, state: 'running', detail: '', started: new Date().toISOString(), finished: null,
      log: `==== ${new Date().toISOString()}  ${action} ${target || ''} (by ${USER.Name})\n` };
    toolsNote(action, target, 'started');
    setTimeout(() => {
      const detail = work();
      Object.assign(tools.job, { state: 'done', detail, finished: new Date().toISOString() });
      tools.job.log += `\n${detail}\n==== Finished at ${tools.job.finished}\n`;
      toolsNote(action, target, `ok: ${detail}`);
    }, tools.tick);
    return sysJson({ started: true, id }, 202);
  }
  function toolsFetch(url, opts) {
    if (tools.away) return new Response('<html>404</html>', { status: 404, headers: { 'Content-Type': 'text/html' } });
    if (!who.admin || !auth.twofa.u) return new Response('', { status: 403 });
    const action = `${(opts.method || 'GET').toUpperCase()} ${url.slice('/status/tools/'.length)}`;
    const name = /^\w+ pkg\/\w+\/([a-z0-9@._+-]+)$/.exec(action)?.[1];
    const inst = n => tools.installed.find(p => p.name === n);
    if (action === 'GET job') return sysJson(tools.job);
    if (action === 'GET log') return sysJson({ entries: tools.log });
    if (action === 'GET pkg/installed') return sysJson({ packages: tools.installed });
    if (action === 'GET pkg/orphans') return sysJson({ orphans: tools.orphans });
    if (action.startsWith('GET pkg/search/')) {
      const term = decodeURIComponent(action.slice('GET pkg/search/'.length)).toLowerCase();
      toolsNote('search', term, 'ok');
      return sysJson({ results: tools.repo.filter(r => r[1].includes(term) || r[3].toLowerCase().includes(term))
        .map(([repo, n, version, description]) => ({ repo, name: n, version, description, installed: !!inst(n), official: true })) });
    }
    if (action.startsWith('GET pkg/info/')) {
      const r = tools.repo.find(x => x[1] === name);
      const p = inst(name);
      if (!r && !p) return sysJson({ error: 'There is no package by that name.' }, 404);
      return sysJson({ installed: !!p, protected: !!p?.protected,
        fields: [['Name', name], ['Version', p?.version || r[2]], ['Description', r?.[3] || 'A package'], ['Repository', r?.[0] || 'extra']] });
    }
    if (action.startsWith('POST pkg/install/')) {
      const r = tools.repo.find(x => x[1] === name);
      if (!r) return sysJson({ error: `${name} is not in the official Arch repositories (core, extra, multilib). The AUR is not offered here.` }, 404);
      return toolsRun('install', name, () => { if (!inst(name)) tools.installed.push(pk(name, r[2], true)); return `Installed ${name}`; });
    }
    if (action.startsWith('POST pkg/remove/')) {
      const p = inst(name);
      if (p?.protected) { toolsNote('remove', name, 'refused: protected'); return sysJson({ error: `${name} is needed by wapa-box or the server, so it is not removed from here.`, protected: true }, 403); }
      if (!p) return sysJson({ error: 'That package is not installed.' }, 404);
      return toolsRun('remove', name, () => { tools.installed = tools.installed.filter(x => x !== p); return `Removed ${name}`; });
    }
    if (action === 'POST pkg/remove-orphans') {
      return toolsRun('remove-orphans', null, () => {
        const n = tools.orphans.length;
        tools.installed = tools.installed.filter(p => !tools.orphans.some(o => o.name === p.name));
        tools.orphans = [];
        return n ? `Removed ${n} orphan package${n === 1 ? '' : 's'}` : 'No orphans to remove';
      });
    }
    if (action === 'POST pkg/clean') return toolsRun('clean', null, () => 'Freed 412MiB');
    if (action === 'GET vpn' || /^POST vpn\/(config|on|off|remove)$/.test(action)) return vpnFetch(action, opts);
    if (action.startsWith('GET files/') || action.startsWith('POST files/')) return filesFetch(url, opts);
    if (/^(GET|POST) mc(\/|$)/.test(action)) return mcFetch(action, opts);
    if (/^(GET|POST) drives(\/|$)/.test(action)) return drivesFetch(action);
    if (/^(GET|POST) bluetooth(\/|$)/.test(action)) return btFetch(action);
    if (/^(GET|POST) wifi(\/|$)/.test(action)) return wifiFetch(action, opts);
    return nasFetch(action, opts) || sysJson({ error: 'Unknown request.' }, 404);
  }
  // The VPN for downloads (vpn.py, through system-trigger.sh's /tools/vpn). vpn.state: 'none' (not
  // set up, as on a new install), 'off' (a config saved, turned off), or 'on'; vpn.up: the tunnel,
  // while on. localStorage mock:vpn = on, off, or down starts the preview that way.
  const vpn = { state: 'none', up: true, wireguard: false, transmission: true, server: 'NL#123', country: 'NL', port: 45678, events: [] };
  try {
    const m = localStorage.getItem('mock:vpn');
    if (m === 'on' || m === 'down') Object.assign(vpn, { state: 'on', up: m === 'on', wireguard: true });
    if (m === 'off') Object.assign(vpn, { state: 'off', wireguard: true });
  } catch {}
  function vpnReport() {
    const now = Date.now();
    const at = ms => new Date(now - ms).toISOString();
    return {
      checked: at(5e3), on: true, connected: vpn.up, since: at(vpn.up ? 3 * 3600e3 : 6 * 60e3),
      message: vpn.up ? `Connected; port ${vpn.port} is forwarded to Transmission.` : "No handshake with Proton's server for 6 minutes.",
      server: vpn.server, country: vpn.country, handshake: at(vpn.up ? 40e3 : 400e3), rx: 812e6, tx: 95e6,
      port: vpn.up ? vpn.port : null, portSince: vpn.up ? at(3 * 3600e3) : null, portError: vpn.up ? null : "Port forwarding didn't work: Proton's gateway didn't answer.",
      transmissionPort: vpn.up ? vpn.port : null, transmissionError: null, nextRestart: null,
      events: vpn.up ? vpn.events : [{ at: at(4 * 60e3), text: "Restarted the tunnel. No handshake with Proton's server for 3 minutes." },
        { at: at(6 * 60e3), text: "The tunnel went down: No handshake with Proton's server for 3 minutes." }, ...vpn.events],
    };
  }
  async function vpnFetch(action, opts) {
    const configured = vpn.state !== 'none';
    if (action === 'GET vpn') {
      return sysJson({ transmission: vpn.transmission, on: vpn.state === 'on', configured, wireguard: vpn.wireguard, source: true,
        config: configured ? { server: vpn.server, country: vpn.country, forwarding: true, ipv6: false, warnings: [] } : {},
        status: vpn.state === 'on' ? vpnReport() : null });
    }
    if (!vpn.transmission) return sysJson({ error: 'The VPN for downloads is for a Transmission on this server (sudo ./install.sh --with-transmission).' }, 409);
    if (action === 'POST vpn/config') {
      const text = typeof opts.body?.text === 'function' ? await opts.body.text() : String(opts.body ?? '');
      const problems = [];
      if (!/^\s*\[Interface\]/m.test(text)) problems.push("There's no [Interface] section. Is it the whole file?");
      if (!/^\s*\[Peer\]/m.test(text)) problems.push("There's no [Peer] section. Is it the whole file?");
      if (/NAT-PMP \(Port Forwarding\) = off/i.test(text)) problems.push("Port forwarding is off in this config. On Proton's site, make a new one with NAT-PMP (Port Forwarding) on, for a P2P server (the double-arrow icon).");
      const extra = /^\s*(PostUp|PreUp|PostDown|PreDown|Table|SaveConfig|FwMark)\s*=/mi.exec(text);
      if (extra) problems.push(`Line ${text.slice(0, extra.index).split('\n').length}: ${extra[1]} is one of wg-quick's own settings, which wapa-box doesn't use. Use the file just as Proton made it.`);
      if (problems.length) {
        toolsNote('vpn-config', null, `refused: ${problems[0]}`);
        return sysJson({ error: "That WireGuard config can't be used.", problems }, 400);
      }
      const m = /^#\s*(([A-Z]{2})(?:-([A-Z]{2}))?[A-Z0-9-]*#\d+)\s*$/m.exec(text);
      if (m) Object.assign(vpn, { server: m[1], country: ['CH', 'IS', 'SE'].includes(m[2]) && m[3] ? m[3] : m[2] });
      const restarted = vpn.state === 'on';
      if (vpn.state === 'none') vpn.state = 'off';
      toolsNote('vpn-config', vpn.server, `ok: saved${restarted ? ', and the tunnel started again with it' : ''}`);
      return sysJson({ ok: true, config: { server: vpn.server, country: vpn.country, forwarding: true, ipv6: false, warnings: [] }, restarted });
    }
    if (action === 'POST vpn/on') {
      if (!configured) return sysJson({ error: 'There is no WireGuard config yet. Pick the file from Proton first.' }, 409);
      return toolsRun('vpn-on', null, () => { Object.assign(vpn, { state: 'on', up: true, wireguard: true }); return 'The VPN for downloads is on: Transmission reaches peers through Proton VPN only.'; });
    }
    if (action === 'POST vpn/off') {
      if (vpn.state !== 'on') return sysJson({ error: 'The VPN for downloads is off already.' }, 409);
      return toolsRun('vpn-off', null, () => { vpn.state = 'off'; return 'The VPN for downloads is off: downloads use the home connection directly. The config stays, to turn it on again.'; });
    }
    if (vpn.state === 'on') return toolsRun('vpn-remove', null, () => { vpn.state = 'none'; return 'The VPN for downloads is off, and its WireGuard config is deleted.'; });
    vpn.state = 'none';
    toolsNote('vpn-remove', null, 'ok: the WireGuard config is deleted');
    return sysJson({ ok: true, detail: 'The WireGuard config is deleted.' });
  }
  // Drives (drives.sh): the disks from the disk report, and the drives set up under /srv/disks.
  tools.drives = { list: [], folder: '/srv/disks', downloads: '/srv/downloads', media: '/srv/media', lastPath: null };
  // Bluetooth (bluetooth.sh): bt.installed = false shows Set up; the scan finds bt.around.
  tools.bt = {
    installed: true, running: true, lastPath: null,
    adapter: { address: '8C:B8:7E:10:22:31', name: 'wapa-box', powered: true, discovering: false, blocked: false },
    devices: [
      { address: 'E4-17-D8-5A-90-12', name: 'Xbox Wireless Controller', icon: 'input-gaming', paired: true, trusted: true, connected: true, battery: 80 },
      { address: '40-1B-5F-77-03-AE', name: 'DualSense Wireless Controller', icon: 'input-gaming', paired: true, trusted: true, connected: false, battery: null },
    ],
    around: [
      { address: 'A0-B1-C2-D3-E4-F5', name: 'G20S PRO Remote', icon: 'input-keyboard', paired: false, trusted: false, connected: false, battery: null },
      { address: '11-22-33-44-55-66', name: 'Pixel 9', icon: 'phone', paired: false, trusted: false, connected: false, battery: null },
      { address: '98-B6-E9-01-02-03', name: 'Pro Controller', icon: 'input-gaming', paired: false, trusted: false, connected: false, battery: null },
    ],
  };
  // Wi-Fi (wifi.sh): wifi.lastBody is the last password the server got (for the tests).
  tools.wifi = {
    installed: true, running: true, device: 'wlan0', radio: true, wired: false, lastPath: null, lastBody: null,
    saved: ['Home-5G', 'Grandma'],
    networks: [
      { ssid: 'Home-5G', signal: 82, secure: true, inUse: true },
      { ssid: 'Neighbours', signal: 51, secure: true, inUse: false },
      { ssid: 'Café Libre', signal: 30, secure: false, inUse: false },
    ],
  };
  function wifiFetch(action, opts) {
    const w = tools.wifi;
    const hexOf = s => [...new TextEncoder().encode(s)].map(x => x.toString(16).padStart(2, '0')).join('');
    const status = () => sysJson({ installed: w.installed, running: w.running, device: w.device, radio: w.radio, wired: w.wired,
      current: w.networks.find(n => n.inUse) || null, saved: w.saved,
      networks: w.networks.map(n => ({ ...n, saved: w.saved.includes(n.ssid) })) });
    let m;
    if (action === 'GET wifi') return status();
    w.lastPath = action;
    if (action === 'POST wifi/scan') return status();
    if ((m = /^POST wifi\/(join|forget)\/([0-9a-f]+)$/.exec(action))) {
      const n = w.networks.find(x => hexOf(x.ssid) === m[2]);
      if (!n) return sysJson({ error: "That network isn't in range." }, 409);
      if (m[1] === 'forget') {
        if (n.inUse) return sysJson({ error: `The server is using ${n.ssid} now. Join another network first.` }, 409);
        w.saved = w.saved.filter(s => s !== n.ssid); toolsNote('wifi-forget', m[2], `ok: Forgot ${n.ssid}`); return sysJson({ ok: true, detail: `Forgot ${n.ssid}` });
      }
      w.lastBody = opts.body ?? null;
      if (n.secure && !w.saved.includes(n.ssid) && (!opts.body || opts.body === 'wrongpassword')) {
        toolsNote('wifi-join', m[2], 'failed'); return sysJson({ error: `Couldn't join ${n.ssid}. Check the password, and that the server is in range.` }, 409);
      }
      w.networks.forEach(x => { x.inUse = x === n; });
      if (!w.saved.includes(n.ssid)) w.saved.push(n.ssid);
      toolsNote('wifi-join', m[2], `ok: Joined ${n.ssid}`);
      return sysJson({ ok: true, detail: `Joined ${n.ssid}` });
    }
    return sysJson({ error: 'Unknown request.' }, 404);
  }
  function btFetch(action) {
    const b = tools.bt;
    const status = () => sysJson({ installed: b.installed, running: b.running, adapter: b.installed && b.running ? b.adapter : null, devices: b.installed && b.running ? b.devices : [] });
    const dev = mac => b.devices.find(d => d.address === mac);
    let m;
    if (action === 'GET bluetooth') return status();
    b.lastPath = action;
    if ((m = /^POST bluetooth\/power\/(on|off)$/.exec(action))) { b.adapter.powered = m[1] === 'on'; toolsNote('bt-power', m[1], 'ok'); return status(); }
    if (action === 'POST bluetooth/setup') return toolsRun('bt-setup', null, () => { b.installed = true; b.running = true; b.adapter.powered = true; return 'Bluetooth is on'; });
    if (action === 'POST bluetooth/scan') {
      return toolsRun('bt-scan', null, () => {
        for (const d of b.around) if (!dev(d.address)) b.devices.push({ ...d });
        const n = b.devices.filter(d => !d.paired).length;
        return `Found ${n} device${n === 1 ? '' : 's'} to pair`;
      });
    }
    if ((m = /^POST bluetooth\/(pair|connect|disconnect|forget)\/([0-9A-F]{2}(?:-[0-9A-F]{2}){5})$/.exec(action))) {
      const d = dev(m[2]);
      if (!d) return sysJson({ error: 'The server does not know that device.' }, 409);
      const name = d.name || d.address;
      return toolsRun(`bt-${m[1]}`, m[2], () => {
        if (m[1] === 'pair') { d.paired = d.trusted = d.connected = true; return `${name} is paired and connected`; }
        if (m[1] === 'connect') { d.connected = true; return 'Connected'; }
        if (m[1] === 'disconnect') { d.connected = false; return 'Disconnected'; }
        b.devices = b.devices.filter(x => x !== d);
        return 'Forgotten: pair it again to use it';
      });
    }
    return sysJson({ error: 'Unknown request.' }, 404);
  }
  function drivesFetch(action) {
    const d = tools.drives;
    const listing = () => sysJson({ checked: disksReport.checked, folder: d.folder, downloads: d.downloads, media: d.media,
      disks: disksReport.disks.map(({ key, name, path, model, size, transport, state, partitions }) => ({ key, name, path, model, size, transport, state, partitions })),
      drives: d.list });
    const ready = (disk, name, fstype, use) => {
      disk.state = 'drive';
      disksReport.warnings = disksReport.warnings.filter(w => w.id !== `drive:${disk.key}`);
      const stamp = '20261202-120000';
      d.list.push({ name, mount: `${d.folder}/${name}`, uuid: '0b7c-mock', fstype, use, disk: disk.name, key: disk.key, mounted: true,
        size: disk.size, free: disk.size - (use === 'move' ? 1210e9 : 0),
        ...(use === 'move' ? { moved: [d.downloads, d.media], old: [`${d.downloads}.wapa-old-${stamp}`, `${d.media}.wapa-old-${stamp}`] } : {}) });
      return `${d.folder}/${name} is ready`;
    };
    let m;
    if (action === 'GET drives') return listing();
    if (action === 'POST drives/scan') { toolsNote('drive-scan', null, 'ok'); return listing(); }
    if ((m = /^POST drives\/setup\/([a-z0-9]+)\/([0-9a-f]{12})\/([a-z0-9-]+)\/(ext4|btrfs)\/(media|move)$/.exec(action))) {
      d.lastPath = action;
      const disk = disksReport.disks.find(x => x.name === m[1] && x.key === m[2]);
      if (!disk || !['blank', 'files'].includes(disk.state)) return sysJson({ error: 'That disk is in use.' }, 409);
      return toolsRun('drive-setup', `${m[1]}:${m[2]}:${m[3]}:${m[4]}:${m[5]}`, () => { disk.partitions = [{ name: `${m[1]}1`, path: `/dev/${m[1]}1`, size: disk.size, fstype: m[4], label: m[3], mounts: [`${d.folder}/${m[3]}`] }]; return ready(disk, m[3], m[4], m[5]); });
    }
    if ((m = /^POST drives\/adopt\/([a-z0-9]+)\/([0-9a-f]{12})\/([a-z0-9-]+)\/(media|move)$/.exec(action))) {
      d.lastPath = action;
      const disk = disksReport.disks.find(x => x.key === m[2] && (x.partitions || []).some(p => p.name === m[1]));
      if (!disk || disk.state !== 'files') return sysJson({ error: 'That disk is in use.' }, 409);
      const part = disk.partitions.find(p => p.name === m[1]);
      return toolsRun('drive-adopt', `${m[1]}:${m[2]}:${m[3]}:${m[4]}`, () => { part.mounts = [`${d.folder}/${m[3]}`]; return ready(disk, m[3], part.fstype, m[4]); });
    }
    if ((m = /^POST drives\/(remove|free-old)\/([a-z0-9-]+)$/.exec(action))) {
      d.lastPath = action;
      const v = d.list.find(x => x.name === m[2]);
      if (!v) return sysJson({ error: `There's no drive called ${m[2]}.` }, 409);
      if (m[1] === 'free-old') return toolsRun('drive-free-old', m[2], () => { const n = (v.old || []).length; v.old = []; return `Freed ${n} old copies.`; });
      return toolsRun('drive-remove', m[2], () => {
        d.list = d.list.filter(x => x !== v);
        const disk = disksReport.disks.find(x => x.key === v.key);
        if (disk) { disk.state = 'files'; disk.partitions.forEach(p => { p.mounts = []; }); }
        return `Stopped using ${m[2]}. Its files are still on it, and it can be unplugged now.`;
      });
    }
    return sysJson({ error: 'Unknown request.' }, 404);
  }
  // NAS (samba.sh, backup.sh): shares and share users, settings backups, btrfs (nas.btrfs = false:
  // an ext4 server, like the test VM).
  const bakName = d => `wapa-box-settings-${d.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}.tar.zst`;
  tools.nas = {
    installed: true, handmade: false, running: true,
    shares: [{ id: 'media', name: 'Media', path: '/srv/media', exists: true, on: true, rw: false },
      { id: 'downloads', name: 'Downloads', path: '/srv/downloads', exists: true, on: true, rw: false },
      { id: 'lib-concerts-concerts', name: 'Concerts', path: '/mnt/archive/concerts', exists: false, on: true, rw: false }],
    users: [{ name: 'living-room', password: true }],
    passwords: {},   // name → the last password set (for the tests: it reached the server in the body)
    timer: false, keep: 7, dir: '/srv/backups/wapa-box',
    backups: [{ name: bakName(new Date(Date.now() - 86400000)), size: 48213504, date: new Date(Date.now() - 86400000).toISOString() }],
    btrfs: true,
    snapshots: [{ id: 300, top: '5', created: '2026-11-30 03:30:00', path: '@/.wapa-snapshots/wapa-20261130-033000', name: 'wapa-20261130-033000', ours: true },
      { id: 290, top: '5', created: '2026-11-01 10:00:00', path: '@/.snapshots/1/snapshot', name: 'snapshot', ours: false }],
    scrub: { Status: 'finished', 'Scrub started': 'Sun Nov 29 03:00:00 2026', 'Error summary': 'no errors found' },
  };
  function nasFetch(action, opts) {
    const n = tools.nas;
    const done = (what, target, detail, code = 200) => { toolsNote(what, target, `ok: ${detail}`); return sysJson({ ok: true, detail }, code); };
    const bad = (what, target, error) => { toolsNote(what, target, `failed: ${error}`); return sysJson({ error }, 409); };
    let m;
    if (action === 'GET shares') return sysJson(n.installed ? { installed: true, handmade: n.handmade, running: n.running, shares: n.shares, users: n.users } : { installed: false, shares: [], users: [] });
    if ((m = /^POST shares\/([a-z0-9-]+)\/(on|off|ro|rw)$/.exec(action))) {
      const s = n.shares.find(x => x.id === m[1]);
      if (!s) return bad(`share-${m[2]}`, m[1], 'Unknown share.');
      if (m[2] === 'on' || m[2] === 'off') s.on = m[2] === 'on'; else s.rw = m[2] === 'rw';
      return done(`share-${m[2]}`, m[1], 'Done');
    }
    if ((m = /^POST smb\/(user|passwd|remove)\/([a-z][a-z0-9_-]{1,31})$/.exec(action))) {
      const [, what, name] = m;
      const u = n.users.find(x => x.name === name);
      if (what === 'remove') {
        if (!u) return bad('smb-remove', name, `There's no share user called ${name}.`);
        n.users = n.users.filter(x => x !== u);
        return done('smb-remove', name, 'Done');
      }
      const pw = typeof opts.body === 'string' ? opts.body : '';
      if (pw.length < 8 || pw.length > 128 || /[\x00-\x1f]/.test(pw)) return sysJson({ error: 'The password must be 8 to 128 characters, with no line breaks.' }, 400);
      if (what === 'user') {
        if (u || ['root', 'jellyfin', 'http'].includes(name)) return bad('smb-add', name, `There is already a user called ${name} on the server. Pick another name.`);
        n.users.push({ name, password: true });
        n.passwords[name] = pw;
        return done('smb-add', name, 'Done', 201);
      }
      if (!u) return bad('smb-passwd', name, `There's no share user called ${name}.`);
      u.password = true;
      n.passwords[name] = pw;
      return done('smb-passwd', name, 'Done');
    }
    if (action === 'GET backup') return sysJson({ dir: n.dir, keep: n.keep, timer: n.timer, backups: n.backups });
    if (action === 'POST backup/now') {
      return toolsRun('backup', null, () => {
        const name = bakName(new Date());
        n.backups = [{ name, size: 50331648, date: new Date().toISOString() }, ...n.backups.filter(b => b.name !== name)].slice(0, n.keep);
        return `Backed up 14 items to ${name} (48MiB)`;
      });
    }
    if ((m = /^POST backup\/timer\/(on|off)$/.exec(action))) { n.timer = m[1] === 'on'; return done('backup-timer', m[1], 'Done'); }
    if ((m = /^POST backup\/delete\/(wapa-box-settings-\d{8}-\d{6}\.tar\.zst)$/.exec(action))) {
      if (!n.backups.some(b => b.name === m[1])) return bad('backup-delete', m[1], "There's no backup by that name.");
      n.backups = n.backups.filter(b => b.name !== m[1]);
      return done('backup-delete', m[1], 'Done');
    }
    if ((m = /^GET backup\/download\/(wapa-box-settings-\d{8}-\d{6}\.tar\.zst)$/.exec(action))) {
      if (!n.backups.some(b => b.name === m[1])) return sysJson({ error: 'There is no backup by that name.' }, 404);
      toolsNote('backup-download', m[1], 'ok');
      return new Response(new Uint8Array([0x28, 0xb5, 0x2f, 0xfd]), { status: 200, headers: { 'Content-Type': 'application/zstd' } });
    }
    if (action === 'GET btrfs') {
      return sysJson(n.btrfs
        ? { btrfs: true, filesystems: [{ id: 'root', type: 'btrfs', mount: '/', device: '/dev/nvme0n1p2', btrfs: true,
          subvolumes: [{ id: 256, top: '5', created: null, path: '@' }, { id: 257, top: '5', created: null, path: '@home' }], snapshots: n.snapshots, scrub: n.scrub }] }
        : { btrfs: false, filesystems: [{ id: 'root', type: 'ext4', mount: '/', btrfs: false }] });
    }
    if ((m = /^POST btrfs\/(root|media)\/(snapshot|scrub|delete\/(wapa-\d{8}-\d{6}))$/.exec(action))) {
      if (!n.btrfs || m[1] !== 'root') return bad(`btrfs-${m[2].split('/')[0]}`, m[1], "That filesystem isn't btrfs.");
      if (m[2] === 'snapshot') {
        const name = `wapa-${new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}`;
        n.snapshots.unshift({ id: 301 + n.snapshots.length, top: '5', created: new Date().toISOString().slice(0, 19).replace('T', ' '), path: `@/.wapa-snapshots/${name}`, name, ours: true });
        return done('btrfs-snapshot', 'root', `Took the read-only snapshot //.wapa-snapshots/${name}`);
      }
      if (m[2] === 'scrub') { n.scrub = { Status: 'running', 'Scrub started': new Date().toString().slice(0, 24) }; return done('btrfs-scrub', 'root', 'Started a scrub of /; it runs in the background'); }
      const s = n.snapshots.find(x => x.name === m[3] && x.ours);
      if (!s) return bad('btrfs-delete', `root/${m[3]}`, "There's no snapshot by that name (only wapa-box's own can be deleted here).");
      n.snapshots = n.snapshots.filter(x => x !== s);
      return done('btrfs-delete', `root/${m[3]}`, `Deleted the snapshot ${m[3]}`);
    }
    return null;
  }
  // Minecraft (minecraft.sh, which install.sh sets up only with --with-minecraft). Off, like a
  // server installed without it: GET mc says {installed: false}, and the page shows no Minecraft.
  // tools.mc.installed = true plays one that's set up: Paper, running, two players online.
  // mc.commands and mc.bodies keep what the page sent (console commands; settings, as sent).
  const mcBak = d => `minecraft-world-${d.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}.tar.zst`;
  const mcTime = () => new Date().toTimeString().slice(0, 8);
  tools.mc = {
    installed: false, software: 'paper', version: '26.3', build: 41, newest: 44, java: 25, eula: true,
    state: 'active', outside: false, firewall: 'on', pvp: true,
    online: ['Alex', 'Steve'], whitelist: ['Alex', 'Steve'], ops: [{ name: 'Alex', level: 4 }],
    props: { motd: 'A wapa-box Minecraft server', difficulty: 'easy', gamemode: 'survival', maxPlayers: 20, viewDistance: 10, whitelist: true },
    log: ['[09:58:01 INFO]: Starting minecraft server version 26.3', '[09:58:04 INFO]: Preparing level "world"',
      '[09:58:19 INFO]: Done (15.2s)! For help, type "help"', '[10:02:11 INFO]: Alex joined the game', '[10:05:40 INFO]: Steve joined the game',
      '[10:06:02 INFO]: <Alex> anyone seen my horse'],
    commands: [], bodies: [],
    keep: 7,
    backups: [{ name: mcBak(new Date(Date.now() - 86400000)), size: 73400320, date: new Date(Date.now() - 86400000).toISOString() }],
  };
  function mcFetch(action, opts) {
    const mc = tools.mc;
    if (!mc.installed) {
      return action === 'GET mc' ? sysJson({ installed: false })
        : sysJson({ error: 'The Minecraft server is not set up. Run sudo ./install.sh --with-minecraft on the server.' }, 404);
    }
    const done = (what, target, detail) => { toolsNote(what, target, `ok: ${detail.replace(/\n/g, ' ')}`); return sysJson({ ok: true, detail }); };
    const bad = (what, target, error) => { toolsNote(what, target, `failed: ${error}`); return sysJson({ error }, 409); };
    const on = mc.state === 'active';
    const notOn = what => bad(what, null, "The server isn't running. Start it first.");
    const busyNow = () => tools.job.state === 'running';
    let m;
    if (action === 'GET mc') {
      return sysJson({ installed: true, software: mc.software, version: mc.version, build: mc.software === 'paper' ? mc.build : null, java: mc.java, eula: mc.eula,
        state: mc.state, sub: on ? 'running' : 'dead', since: on ? new Date(Date.now() - 3600000).toISOString() : null,
        memory: { used: on ? 2254857830 : null, max: 4294967296, setting: '4G' },
        online: on, players: on ? mc.online : [], count: on ? mc.online.length : 0, max: mc.props.maxPlayers,
        tps: on && mc.software === 'paper' ? [20, 19.97, 20] : null, mspt: on && mc.software !== 'paper' ? 11.4 : null, pvp: on ? mc.pvp : null,
        outside: mc.outside, firewall: mc.firewall, port: 25565, dir: '/srv/minecraft', backupDir: '/srv/backups/minecraft', addresses: ['192.168.1.20'] });
    }
    if (action === 'GET mc/log') return sysJson({ lines: mc.log.slice(-300) });
    if (action === 'GET mc/players') {
      return sysJson({ running: on, online: on ? mc.online : [], whitelist: [...mc.whitelist].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())), ops: mc.ops });
    }
    if (action === 'GET mc/props') return sysJson(mc.props);
    if (action === 'GET mc/backups') return sysJson({ dir: '/srv/backups/minecraft', keep: mc.keep, backups: mc.backups });
    if (action === 'GET mc/update-check') {
      return sysJson(mc.software === 'paper' ? { software: 'paper', version: mc.version, build: mc.build, newest: mc.newest, newer: mc.newest > mc.build }
        : { software: 'vanilla', version: mc.version, build: null, newest: null, newer: false });
    }
    if ((m = /^POST mc\/(start|stop|restart)$/.exec(action))) {
      if (busyNow()) return sysJson({ error: 'Another server tool action is running. Wait for it to finish.' }, 409);
      if (m[1] !== 'stop' && !mc.eula) return bad(`mc-${m[1]}`, null, "Mojang's EULA isn't accepted, so the server doesn't start. On the server: sudo ./install.sh --accept-minecraft-eula (https://aka.ms/MinecraftEULA).");
      mc.state = m[1] === 'stop' ? 'inactive' : 'active';
      mc.log.push(`[${mcTime()} INFO]: ${m[1] === 'stop' ? 'Stopping the server' : 'Done (14.8s)! For help, type "help"'}`);
      return done(`mc-${m[1]}`, null, { start: 'Starting; it takes a minute before players can join.', stop: 'Stopping; the world is saved first.',
        restart: 'Restarting; players are disconnected, and can join again in a minute.' }[m[1]]);
    }
    if ((m = /^POST mc\/outside\/(on|off)$/.exec(action))) {
      mc.outside = m[1] === 'on';
      return done('mc-outside', m[1], mc.outside ? "Friends outside can join: wapa-box's firewall lets anyone reach TCP port 25565. Forward that port on your router to this server yourself."
        : 'Only the home network can join the Minecraft server now.');
    }
    if (action === 'POST mc/cmd') {
      const cmd = String(opts.body ?? '').replace(/\n$/, '').replace(/^\//, '');
      if (!cmd || cmd.length > 256 || /[\x00-\x1f\x7f]/.test(cmd)) return sysJson({ error: 'A command is one line of at most 256 characters.' }, 400);
      if (!on) return notOn('mc-console');
      mc.commands.push(cmd);
      mc.log.push(`[${mcTime()} INFO]: [Rcon] ${cmd}`);
      const out = /^list\b/.test(cmd) ? `There are ${mc.online.length} of a max of ${mc.props.maxPlayers} players online: ${mc.online.join(', ')}`
        : /^time set /.test(cmd) ? `Set the time to ${cmd.slice(9)}` : /^say /.test(cmd) ? '(no answer)' : `Unknown or incomplete command, see below for error\n${cmd}<--[HERE]`;
      return done('mc-console', cmd, out);
    }
    if (action === 'POST mc/props') {
      const type = opts.headers?.['Content-Type'] || '';
      let body = null;
      try { body = JSON.parse(String(opts.body ?? '')); } catch { /* answered below */ }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return sysJson({ error: 'Send the settings as a JSON object.' }, 400);
      mc.bodies.push({ type, body });
      const known = ['motd', 'difficulty', 'gamemode', 'maxPlayers', 'viewDistance', 'whitelist', 'pvp'];
      const odd = Object.keys(body).find(k => !known.includes(k));
      if (odd) return bad('mc-settings', Object.keys(body).join(','), `${odd} isn't a setting that can be changed here.`);
      if ('pvp' in body && !on) return bad('mc-settings', Object.keys(body).join(','), 'PvP is a game rule kept in the world: start the server to change it.');
      for (const k of known) if (k in body && k !== 'pvp') mc.props[k] = body[k];
      if ('pvp' in body) mc.pvp = body.pvp;
      return done('mc-settings', Object.keys(body).sort().join(','), on ? 'Saved; difficulty, game mode and whitelist changed right away. Max players changes at the next restart.'
        : 'Saved; the server uses them when it starts.');
    }
    if (action === 'POST mc/backup') {
      return toolsRun('mc-backup', null, () => {
        const name = mcBak(new Date());
        const gone = Math.max(0, mc.backups.length + 1 - mc.keep);
        mc.backups = [{ name, size: 75497472, date: new Date().toISOString() }, ...mc.backups.filter(b => b.name !== name)].slice(0, mc.keep);
        return `Backed up the world to ${name} (72MiB)${gone ? `; removed ${gone} older` : ''}`;
      });
    }
    if (action === 'POST mc/update') {
      if (mc.software !== 'paper') return sysJson({ error: 'Updates from here are for Paper.' }, 409);
      return toolsRun('mc-update', null, () => {
        const name = mcBak(new Date());
        mc.backups = [{ name, size: 75497472, date: new Date().toISOString() }, ...mc.backups.filter(b => b.name !== name)].slice(0, mc.keep);
        const was = mc.build;
        mc.build = mc.newest;
        return was >= mc.newest ? `Paper ${mc.version} build ${was} is the newest already` : `Updated Paper ${mc.version} to build ${mc.newest}${on ? ', and restarted' : ''}`;
      });
    }
    if ((m = /^POST mc\/backup-delete\/(minecraft-world-\d{8}-\d{6}\.tar\.zst)$/.exec(action))) {
      if (!mc.backups.some(b => b.name === m[1])) return bad('mc-backup-delete', m[1], "There's no world backup by that name.");
      mc.backups = mc.backups.filter(b => b.name !== m[1]);
      return done('mc-backup-delete', m[1], `Deleted ${m[1]}`);
    }
    if ((m = /^POST mc\/(whitelist-add|whitelist-remove|op|deop|kick)\/([A-Za-z0-9_]{1,16})$/.exec(action))) {
      const [, what, name] = m;
      if (!on) return notOn(`mc-${what}`);
      const has = (list, n) => list.some(x => (x.name || x).toLowerCase() === n.toLowerCase());
      let out = '';
      if (what === 'whitelist-add') {
        if (name === 'NoSuchPlayer') return bad('mc-whitelist-add', name, 'That player does not exist');
        out = has(mc.whitelist, name) ? 'Player is already whitelisted' : (mc.whitelist.push(name), `Added ${name} to the whitelist`);
      }
      if (what === 'whitelist-remove') out = has(mc.whitelist, name) ? (mc.whitelist = mc.whitelist.filter(x => x.toLowerCase() !== name.toLowerCase()), `Removed ${name} from the whitelist`) : 'Player is not whitelisted';
      if (what === 'op') out = has(mc.ops, name) ? 'Nothing changed. The player already is an operator' : (mc.ops.push({ name, level: 4 }), `Made ${name} a server operator`);
      if (what === 'deop') out = has(mc.ops, name) ? (mc.ops = mc.ops.filter(o => o.name.toLowerCase() !== name.toLowerCase()), `Made ${name} no longer a server operator`) : 'Nothing changed. The player is not an operator';
      if (what === 'kick') out = has(mc.online, name) ? (mc.online = mc.online.filter(x => x !== name), `Kicked ${name}: Kicked by an admin`) : 'No player was found';
      return done(`mc-${what}`, name, out);
    }
    return sysJson({ error: 'Unknown request.' }, 404);
  }


  // ---------- Games ----------
  // nginx's /games/list/ (autoindex JSON of the games folder) and /games/file/, for signed-in
  // accounts only, with a few made-up games, and saves.py's /games/saves/ (the signed-in
  // account's saves: saves, by "<system>/<file>", stored at when[...] in seconds since 1970;
  // savesDown: the saves service doesn't answer). A few saves are there from the start, for the
  // Recently played row: one of a game no longer in its folder, and a .bak that is newer than its
  // save (saves.py never lists those; the row leaves them out anyway).
  // No emulator runs here: the player frame is preview/games-stub.html, which says what it was
  // asked to play, and loads and stores a pretend save the way the real frame does.
  window.WAPA_GAMES_PLAYER = 'games-stub.html';
  const gf = (name, size = 262144) => ({ name, type: 'file', mtime: 'Mon, 01 Dec 2026 10:00:00 GMT', size });
  const gday = n => Math.floor(Date.now() / 1000) - Math.round(n * 86400);
  const games = {
    on: true,
    calls: [],
    saves: {
      'nes/Lantern_Quest_(USA).srm': Uint8Array.of(1, 2),
      'nes/Lantern_Quest_(USA).srm.bak': Uint8Array.of(1),
      'snes/Paper Moons.srm': Uint8Array.of(3),
      'snes/Paper Moons.state': Uint8Array.of(4, 5),
      'snes/Gone Game.srm': Uint8Array.of(6),
      'psx/Red Static.srm': Uint8Array.of(7),
    },
    when: {
      'nes/Lantern_Quest_(USA).srm': gday(2),
      'nes/Lantern_Quest_(USA).srm.bak': gday(0.1),
      'snes/Paper Moons.srm': gday(6),
      'snes/Paper Moons.state': gday(1),
      'snes/Gone Game.srm': gday(0.5),
      'psx/Red Static.srm': gday(9),
    },
    savesDown: false,
    folders: {
      nes: [gf('Lantern_Quest_(USA).nes'), gf('Lantern_Quest_(USA).png', 2048), gf('Static Runner.nes'), gf('notes.txt', 12), gf('.hidden.nes')],
      snes: [gf('Cold Orbit Racing.sfc'), gf('Cold Orbit Racing.jpg', 4096), gf('Paper Moons.smc')],
      // Blue Hour plays in the browser only: the TV's PlayStation emulator doesn't read .iso.
      psx: [gf('Red Static.chd', 4e8), gf('Glasshouse (Disc 1).pbp', 5e8), gf('Blue Hour.iso', 3e8), gf('SCPH5501.BIN', 524288)],
      gba: [],
    },
  };
  const ARTWORK = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8" fill="#a2850f"/><rect x="2" y="2" width="4" height="4" fill="#2a2108"/></svg>';
  function gamesFetch(url, opts) {
    const path = decodeURIComponent(url.split('?')[0]);
    games.calls.push(path);
    // Games off: nginx has no /games/ locations, so the app's own page answers.
    if (!games.on) return new Response('<!doctype html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
    const auth = (opts.headers instanceof Headers ? opts.headers.get('Authorization') : opts.headers?.Authorization) || '';
    if (!/Token="/.test(auth)) return new Response('', { status: 401 });
    const json = v => new Response(JSON.stringify(v), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (path === '/games/list/') return json(Object.keys(games.folders).map(name => ({ name, type: 'directory', mtime: 'Mon, 01 Dec 2026 10:00:00 GMT' })));
    let m = /^\/games\/saves\/(?:([a-z0-9]+)\/([^/]+))?$/.exec(path);
    if (m) {
      const method = (opts.method || 'GET').toUpperCase();
      if (games.savesDown) return new Response('', { status: 502 });
      if (!m[1]) {
        return json(Object.entries(games.saves).map(([k, v]) => ({ system: k.split('/')[0], file: k.split('/')[1], size: v.length, when: games.when[k] ?? 1795000000 })));
      }
      const key = `${m[1]}/${m[2]}`;
      if (method === 'PUT') {
        games.saves[key] = new Uint8Array(opts.body);
        games.when[key] = Math.floor(Date.now() / 1000);
        return new Response(null, { status: 204 });
      }
      return games.saves[key] ? new Response(games.saves[key], { status: 200, headers: { 'Content-Type': 'application/octet-stream' } })
        : new Response('{"error":"no save yet"}', { status: 404, headers: { 'Content-Type': 'application/json' } });
    }
    m = /^\/games\/list\/([a-z0-9]+)\/$/.exec(path);
    if (m) return games.folders[m[1]] ? json(games.folders[m[1]]) : new Response('', { status: 404 });
    m = /^\/games\/file\/([a-z0-9]+)\/([^/]+)$/.exec(path);
    if (m && games.folders[m[1]]?.some(f => f.name === m[2])) {
      return /\.(png|jpe?g)$/i.test(m[2])
        ? new Response(ARTWORK, { status: 200, headers: { 'Content-Type': 'image/svg+xml' } })
        : new Response(new Uint8Array(16), { status: 200 });
    }
    return new Response('', { status: 404 });
  }

  // ---------- Play on TV ----------
  // tv-launch.py behind nginx's /tv/ (PLAN 2.10c): /tv/state, /tv/play (409 while a game runs,
  // unless "replace" is true) and /tv/stop. on: false answers 404 for all of /tv/, as nginx does
  // without Play on TV or away from home; down: 502, as nginx does while the TV screen's session
  // isn't running. running: the game on the TV ({ system, file, user_id, user, started }) or null,
  // last: the one before; calls: "METHOD path body" for each request; wait: ms each answer takes;
  // refuse: { status, error } for the next play request, as the launcher refuses (then cleared).
  const tv = { on: true, down: false, running: null, last: null, calls: [], wait: 50, refuse: null };
  const tvNow = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  async function tvFetch(url, opts) {
    const path = url.split('?')[0];
    const method = (opts.method || 'GET').toUpperCase();
    tv.calls.push(`${method} ${path}${opts.body ? ` ${opts.body}` : ''}`);
    await new Promise(r => setTimeout(r, tv.wait));
    const page = (status, text) => new Response(`<html><body><center><h1>${status} ${text}</h1></center></body></html>`, { status, headers: { 'Content-Type': 'text/html' } });
    if (!tv.on) return page(404, 'Not Found');
    if (tv.down) return page(502, 'Bad Gateway');
    const auth = (opts.headers instanceof Headers ? opts.headers.get('Authorization') : opts.headers?.Authorization) || '';
    if (!/Token="/.test(auth)) return page(401, 'Authorization Required');
    const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
    const no = (status, error) => json({ error }, status);
    const end = () => { if (tv.running) tv.last = { ...tv.running, ended: tvNow(), status: 0 }; tv.running = null; };
    if (path === '/tv/state' && method === 'GET') return json(tv.running ? { running: true, ...tv.running } : { running: false, last: tv.last });
    if (path === '/tv/stop' && method === 'POST') { end(); return new Response(null, { status: 204 }); }
    if (path !== '/tv/play' || method !== 'POST') return no(404, 'Not here.');
    let msg;
    try { msg = JSON.parse(opts.body); } catch { return no(400, 'Send JSON.'); }
    const folder = games.folders[msg?.system];
    if (!folder) return no(400, "wapa-box doesn't play that system.");
    const ext = (/\.([^.]+)$/.exec(msg.file || '')?.[1] || '').toLowerCase();
    if (msg.system === 'psx' && ['iso', 'img', 'zip', '7z'].includes(ext)) {
      return no(400, `PlayStation games on the TV need to be .chd or .pbp files (the TV's emulator can't read .${ext}). chdman, from the mame-tools package, makes a .chd.`);
    }
    if (!folder.some(f => f.name === msg.file)) return no(404, "That game isn't in the games folder.");
    if (tv.refuse) { const { status, error } = tv.refuse; tv.refuse = null; return no(status, error); }
    if (tv.running && msg.replace !== true) return no(409, `${tv.running.user} is playing ${tv.running.file} on the TV. Stop it first.`);
    end();
    const me = JSON.parse(localStorage.getItem('session') || 'null');
    tv.running = { system: msg.system, file: msg.file, user_id: String(me?.userId || '').replace(/-/g, '').toLowerCase(), user: me?.name || 'someone', started: tvNow() };
    return new Response(null, { status: 204 });
  }

  // ---------- Server tools: files (files.py through system-trigger.sh) ----------
  // Three roots in memory. Moves between Movies and Downloads play another drive (a job), and
  // so do deleting for good and emptying the trash. files.uploads: the pieces seen, per upload.
  const fday = n => Math.floor(Date.now() / 1000) - n * 86400;
  const fdir = (kids, n = 3) => ({ type: 'dir', modified: fday(n), kids });
  const ffile = (size, n = 2) => ({ type: 'file', size, modified: fday(n) });
  const files = {
    roots: [{ id: 'a1b2c3d4e5f6', name: 'Movies', path: '/srv/media/movies', kind: 'library', drive: 1 },
      { id: 'b2c3d4e5f6a1', name: 'Shows', path: '/srv/media/shows', kind: 'library', drive: 1 },
      { id: 'c3d4e5f6a1b2', name: 'Downloads', path: '/srv/downloads', kind: 'downloads', drive: 2 },
      // The games folder (games on): what the Games page adds games to. An upload there shows up
      // in the Games lists too (games.folders).
      { id: 'd4e5f6a1b2c3', name: 'Games', path: '/srv/media/games', kind: 'games', drive: 1 }],
    tree: {
      d4e5f6a1b2c3: fdir(Object.fromEntries(['nes', 'snes', 'gb', 'gbc', 'gba', 'megadrive', 'n64', 'psx'].map(d => [d, fdir({})]))),
      a1b2c3d4e5f6: fdir({
        'Pale Frequency (2021)': fdir({ 'Pale Frequency (2021).mkv': ffile(4.2e9), 'Pale Frequency (2021).en.srt': ffile(81234) }),
        'Hidden Corridor (2019)': fdir({ 'Hidden Corridor (2019).mkv': ffile(2.9e9) }),
        'Broken Meridian (2022)': fdir({}),
      }),
      b2c3d4e5f6a1: fdir({ 'Harbor Lights': fdir({ 'Season 1': fdir(Object.fromEntries([1, 2, 10].map(n => [`Harbor Lights - S01E${String(n).padStart(2, '0')}.mkv`, ffile(1.1e9)]))) }) }),
      c3d4e5f6a1b2: fdir({
        'Starfall.Courier.S01.1080p': fdir({ 'Starfall.Courier.S01E01.mkv': ffile(1.4e9), 'Starfall.Courier.S01E02.mkv': ffile(1.4e9) }),
        'Silent.Archive.2023.2160p.mkv': ffile(18.6e9, 1),
        [`A very long release name that goes on and on.${'x'.repeat(60)}.mkv`]: ffile(7e8, 1),
      }),
    },
    uploads: {},
    calls: [],
    pageSize: null,
  };
  for (let i = 1; i <= 230; i++) files.tree.c3d4e5f6a1b2.kids[`sample-${String(i).padStart(3, '0')}.nfo`] = ffile(900 + i, 4);
  const fparts = p => (p ? p.split('/') : []);
  function fnode(rootId, p) {
    let n = files.tree[rootId];
    for (const part of fparts(p)) {
      if (part === '..' || part === '.' || part === '' || !n || n.kids == null) return null;
      n = n.kids[part];
    }
    return n || null;
  }
  const fnatural = s => s.toLowerCase().replace(/\d+/g, d => d.padStart(12, '0'));
  function filesFetch(url, opts) {
    const u = new URL(url, location.origin);
    const action = u.pathname.slice('/status/tools/files/'.length);
    const q = Object.fromEntries(u.searchParams);
    const method = (opts.method || 'GET').toUpperCase();
    files.calls.push(`${method} ${action} ${u.searchParams}`);
    const root = files.roots.find(r => r.id === q.root);
    const shown = (r, p) => (p ? `${r.name}/${p}` : r.name);
    if (method === 'GET' && action === 'roots') return sysJson({ roots: files.roots.map(({ drive, ...r }) => r) });
    if (!root) return sysJson({ error: 'That folder is not one wapa-box manages (any more).' }, 404);
    const at = fnode(root.id, q.path || '');
    if (!at) return sysJson({ error: 'It is not there any more.' }, 404);
    const parts = fparts(q.path || '');
    const parentOf = () => fnode(root.id, parts.slice(0, -1).join('/'));
    const name = parts.at(-1);
    if (method === 'GET' && action === 'list') {
      if (!at.kids) return sysJson({ error: 'That is not a folder.' }, 400);
      const order = e => (e.type === 'trash' ? 0 : e.type === 'dir' ? 1 : 2);
      const entries = Object.entries(at.kids).map(([n, e]) => ({ name: n, type: n === '.wapa-trash' ? 'trash' : e.type, modified: e.modified, ...(e.type === 'file' ? { size: e.size } : {}) }))
        .sort((a, b) => order(a) - order(b) || fnatural(a.name).localeCompare(fnatural(b.name)));
      const offset = Number(q.offset || 0);
      const limit = Math.min(500, files.pageSize || Number(q.limit || 200));
      return sysJson({ root: root.id, path: q.path || '', total: entries.length, offset, entries: entries.slice(offset, offset + limit),
        inTrash: parts.includes('.wapa-trash'), trashFolder: name === '.wapa-trash', free: 812e9, size: 4e12 });
    }
    if (method !== 'POST') return sysJson({ error: 'Unknown request.' }, 404);
    const bad = n => fileNameWhy(n);
    if (action === 'ticket') {
      if (at.type !== 'file') return sysJson({ error: 'Only files can be downloaded.' }, 400);
      toolsNote('download', shown(root, q.path), 'ok');
      return sysJson({ url: URL.createObjectURL(new Blob([`stand-in for ${name}`], { type: 'application/octet-stream' })) });
    }
    if (action === 'mkdir') {
      if (bad(q.name)) return sysJson({ error: bad(q.name) }, 400);
      if (at.kids[q.name]) return sysJson({ error: 'There is something by that name there already.' }, 409);
      at.kids[q.name] = fdir({}, 0);
      toolsNote('new folder', shown(root, [q.path, q.name].filter(Boolean).join('/')), 'ok');
      return sysJson({ done: true });
    }
    if (action === 'upload' || action === 'upload-cancel') {
      if (action === 'upload-cancel') { delete files.uploads[q.id]; return sysJson({ done: true }); }
      if (bad(q.name)) return sysJson({ error: bad(q.name) }, 400);
      const up = files.uploads[q.id] || (files.uploads[q.id] = { have: 0, pieces: [] });
      const n = opts.body?.size ?? 0;
      if (Number(q.offset) !== up.have) return sysJson({ error: 'The upload is at another place.', have: up.have }, 409);
      if (!up.have && at.kids[q.name]) { delete files.uploads[q.id]; return sysJson({ error: 'There is something by that name there already.' }, 409); }
      up.have += n;
      up.pieces.push(n);
      if (up.have < Number(q.size)) return sysJson({ have: up.have });
      at.kids[q.name] = ffile(up.have, 0);
      if (root.kind === 'games') (games.folders[q.path] ||= []).push(gf(q.name, up.have));
      toolsNote('upload', shown(root, [q.path, q.name].filter(Boolean).join('/')), `ok: ${up.have} bytes${root.kind === 'library' ? ` (rescanning ${root.name})` : ''}`);
      return sysJson({ have: up.have, done: true, rescan: root.kind === 'library' ? [root.name] : [] });
    }
    if (!parts.length) return sysJson({ error: 'Not the top folder itself.' }, 400);
    if (name === '.wapa-trash' && action !== 'empty-trash') return sysJson({ error: 'The trash folder stays; empty it instead.' }, 400);
    const rescan = root.kind === 'library' ? [root.name] : [];
    if (action === 'rename') {
      if (bad(q.name)) return sysJson({ error: bad(q.name) }, 400);
      const parent = parentOf();
      if (parent.kids[q.name]) return sysJson({ error: 'There is something by that name there already.' }, 409);
      parent.kids[q.name] = at;
      delete parent.kids[name];
      toolsNote('rename', `${shown(root, q.path)} -> ${q.name}`, 'ok');
      return sysJson({ done: true, rescan });
    }
    if (action === 'move') {
      const toRoot = files.roots.find(r => r.id === (q.toRoot || root.id));
      const into = toRoot && fnode(toRoot.id, q.to || '');
      if (!into?.kids) return sysJson({ error: 'Move it into a folder.' }, 400);
      const to = q.to || '';
      if (toRoot === root && at.kids && (to === q.path || to.startsWith(`${q.path}/`))) return sysJson({ error: 'A folder cannot go inside itself.' }, 400);
      if (into.kids[name]) return sysJson({ error: 'There is something by that name there already.' }, 409);
      const what = `${shown(root, q.path)} -> ${shown(toRoot, q.to)}`;
      const go = () => { into.kids[name] = at; delete parentOf().kids[name]; };
      if (toRoot.drive !== root.drive) return toolsRun('move', what, () => { go(); return `Moved ${name}`; });
      go();
      toolsNote('move', what, 'ok');
      return sysJson({ done: true, rescan: [...new Set([...rescan, ...(toRoot.kind === 'library' ? [toRoot.name] : [])])] });
    }
    if (action === 'delete') {
      if (parts.slice(0, -1).includes('.wapa-trash')) return toolsRun('delete forever', shown(root, q.path), () => { delete parentOf().kids[name]; return 'Deleted 1 item for good'; });
      const top = files.tree[root.id];
      const trash = top.kids['.wapa-trash'] || (top.kids['.wapa-trash'] = fdir({}, 0));
      let n = name;
      for (let i = 2; trash.kids[n]; i++) n = name.replace(/(\.[^.]*)?$/, ` (${i})$1`);
      trash.kids[n] = at;
      delete parentOf().kids[name];
      toolsNote('delete', shown(root, q.path), `ok: in ${root.name}/.wapa-trash`);
      return sysJson({ done: true, trash: '.wapa-trash', rescan });
    }
    if (action === 'empty-trash') {
      if (name !== '.wapa-trash') return sysJson({ error: 'That is not a trash folder.' }, 400);
      const n = Object.keys(at.kids).length;
      if (!n) return sysJson({ done: true, empty: true });
      return toolsRun('empty trash', shown(root, q.path), () => { at.kids = {}; return `Deleted ${n} item${n === 1 ? '' : 's'} for good`; });
    }
    return sysJson({ error: 'Unknown request.' }, 404);
  }

  // ---------- Casting ----------
  // A stand-in for Google's Cast framework (what cast_sender.js adds), so the player's Cast button
  // and panel work in the preview and in tests/e2e/cast.js. No TV is found until
  // __mock.cast.addDevice(name). The pretend TV plays on a clock and keeps what it was asked:
  // loads, seeks, subtitle changes and volumes. finish() plays it to the end; endFromTv() ends the
  // session from the TV's side, the order the real RemotePlayer resets in.
  const castEvents = () => {
    const m = {};
    return {
      add: (t, f) => { (m[t] ||= []).push(f); },
      remove: (t, f) => { m[t] = (m[t] || []).filter(x => x !== f); },
      emit: (t, e) => (m[t] || []).slice().forEach(f => f(e)),
    };
  };
  const castCtxEvents = castEvents();
  const castCtlEvents = castEvents();
  const castPlayer = { isConnected: false, isMediaLoaded: false, duration: 0, currentTime: 0, volumeLevel: 1, isMuted: false, isPaused: false, playerState: null, mediaInfo: null };
  const castChange = (field, value) => {
    castPlayer[field] = value;
    castCtlEvents.emit('anyChanged', { type: 'anyChanged', field, value });
  };
  const CastState = { NO_DEVICES_AVAILABLE: 'NO_DEVICES_AVAILABLE', NOT_CONNECTED: 'NOT_CONNECTED', CONNECTING: 'CONNECTING', CONNECTED: 'CONNECTED' };
  const SessionState = { NO_SESSION: 'NO_SESSION', SESSION_STARTING: 'SESSION_STARTING', SESSION_STARTED: 'SESSION_STARTED', SESSION_START_FAILED: 'SESSION_START_FAILED', SESSION_ENDING: 'SESSION_ENDING', SESSION_ENDED: 'SESSION_ENDED', SESSION_RESUMED: 'SESSION_RESUMED' };
  let castOn = null;      // the session, while connected
  let castClock = null;
  const castMediaSession = { media: null, idleReason: null, editTracksInfo(req, ok) { castMock.tracks.push(req.activeTrackIds); setTimeout(ok, 30); } };
  const castNow = () => (castOn ? CastState.CONNECTED : castMock.devices.length ? CastState.NOT_CONNECTED : CastState.NO_DEVICES_AVAILABLE);
  const castStateChanged = () => castCtxEvents.emit('caststatechanged', { type: 'caststatechanged', castState: castNow() });
  const castSessionChanged = sessionState => castCtxEvents.emit('sessionstatechanged', { type: 'sessionstatechanged', sessionState, session: castOn });
  const castRun = () => {
    clearInterval(castClock);
    castClock = setInterval(() => {
      if (!castPlayer.isMediaLoaded || castPlayer.isPaused) return;
      castChange('currentTime', Math.min(castPlayer.duration || Infinity, castPlayer.currentTime + 0.25));
    }, 250);
  };
  const castHangUp = () => {
    if (!castOn) return;
    castMock.ended++;
    clearInterval(castClock);
    castMediaSession.media = null;
    castOn = null;
    castChange('isMediaLoaded', false);
    castChange('playerState', null);
    castChange('mediaInfo', null);
    castChange('currentTime', 0);
    castChange('duration', 0);
    castChange('isConnected', false);
    castSessionChanged(SessionState.SESSION_ENDED);
    castStateChanged();
  };
  const castSessionFor = name => ({
    getCastDevice: () => ({ friendlyName: name }),
    getMediaSession: () => (castMediaSession.media ? castMediaSession : null),
    loadMedia(req) {
      const m = req.media;
      castMock.loads.push({
        url: m.contentId, contentType: m.contentType, currentTime: req.currentTime, autoplay: req.autoplay,
        activeTrackIds: req.activeTrackIds, title: m.metadata?.title, poster: m.metadata?.images?.[0]?.url,
        tracks: (m.tracks || []).map(t => ({ id: t.trackId, url: t.trackContentId, type: t.trackContentType, name: t.name })),
        customData: m.customData,
      });
      return new Promise(resolve => setTimeout(() => {
        castMediaSession.media = m;
        castMediaSession.idleReason = null;
        castChange('mediaInfo', m);
        castChange('duration', m.customData?.runtime || 1440);
        castChange('currentTime', req.currentTime || 0);
        castChange('isPaused', req.autoplay === false);
        castChange('isMediaLoaded', true);
        castChange('playerState', req.autoplay === false ? 'PAUSED' : 'PLAYING');
        castRun();
        resolve();
      }, 80));
    },
    endSession() { castHangUp(); },
  });
  const castContext = {
    setOptions(o) { castMock.options = o; },
    addEventListener: castCtxEvents.add,
    removeEventListener: castCtxEvents.remove,
    getCastState: castNow,
    getCurrentSession: () => castOn,
    // Chrome's list of TVs: the first one is picked, or __mock.cast.cancel closes the list.
    requestSession() {
      castMock.requests++;
      if (castMock.cancel || !castMock.devices.length) return Promise.reject('cancel');
      return new Promise(resolve => setTimeout(() => {
        castOn = castSessionFor(castMock.devices[0]);
        castChange('isConnected', true);
        castSessionChanged(SessionState.SESSION_STARTED);
        castStateChanged();
        resolve();
      }, 60));
    },
    endCurrentSession() { castHangUp(); },
  };
  window.chrome = window.chrome || {};
  window.chrome.cast = {
    AutoJoinPolicy: { TAB_AND_ORIGIN_SCOPED: 'tab_and_origin_scoped', ORIGIN_SCOPED: 'origin_scoped', PAGE_SCOPED: 'page_scoped' },
    Image: function Image(url) { this.url = url; },
    media: {
      DEFAULT_MEDIA_RECEIVER_APP_ID: 'CC1AD845',
      StreamType: { BUFFERED: 'BUFFERED', LIVE: 'LIVE' },
      HlsSegmentFormat: { AAC: 'aac', TS: 'ts' },
      HlsVideoSegmentFormat: { MPEG2_TS: 'mpeg2_ts', FMP4: 'fmp4' },
      TrackType: { TEXT: 'TEXT', AUDIO: 'AUDIO', VIDEO: 'VIDEO' },
      TextTrackType: { SUBTITLES: 'SUBTITLES', CAPTIONS: 'CAPTIONS' },
      IdleReason: { CANCELLED: 'CANCELLED', INTERRUPTED: 'INTERRUPTED', FINISHED: 'FINISHED', ERROR: 'ERROR' },
      MediaInfo: function MediaInfo(contentId, contentType) { Object.assign(this, { contentId, contentType, streamType: 'BUFFERED', metadata: null, tracks: null, customData: null }); },
      LoadRequest: function LoadRequest(media) { Object.assign(this, { media, autoplay: true, currentTime: 0, activeTrackIds: null }); },
      Track: function Track(trackId, type) { Object.assign(this, { trackId, type, trackContentId: null, trackContentType: null, subtype: null, name: null, language: null }); },
      EditTracksInfoRequest: function EditTracksInfoRequest(activeTrackIds) { this.activeTrackIds = activeTrackIds; },
      TvShowMediaMetadata: function TvShowMediaMetadata() { this.metadataType = 2; },
      MovieMediaMetadata: function MovieMediaMetadata() { this.metadataType = 1; },
    },
  };
  window.cast = {
    framework: {
      CastContext: { getInstance: () => castContext },
      CastContextEventType: { CAST_STATE_CHANGED: 'caststatechanged', SESSION_STATE_CHANGED: 'sessionstatechanged' },
      CastState,
      SessionState,
      RemotePlayer: function RemotePlayer() { return castPlayer; },
      RemotePlayerEventType: { ANY_CHANGE: 'anyChanged' },
      RemotePlayerController: function RemotePlayerController() {
        this.addEventListener = castCtlEvents.add;
        this.removeEventListener = castCtlEvents.remove;
        this.playOrPause = () => {
          if (!castPlayer.isMediaLoaded) return;
          castChange('isPaused', !castPlayer.isPaused);
          castChange('playerState', castPlayer.isPaused ? 'PAUSED' : 'PLAYING');
        };
        // Like the real one: the time is set on the RemotePlayer first, then seek() sends it.
        this.seek = () => { castMock.seeks.push(castPlayer.currentTime); castChange('currentTime', castPlayer.currentTime); };
        this.setVolumeLevel = () => { castMock.volumes.push(castPlayer.volumeLevel); castChange('volumeLevel', castPlayer.volumeLevel); };
        this.muteOrUnmute = () => castChange('isMuted', !castPlayer.isMuted);
      },
    },
  };
  Object.assign(castMock, {
    player: castPlayer,
    cancel: false,
    addDevice(name = 'Living Room TV') { castMock.devices.push(name); castStateChanged(); },
    session: () => castOn,
    finish() {
      castChange('currentTime', castPlayer.duration);
      castMediaSession.idleReason = 'FINISHED';
      castChange('playerState', 'IDLE');
      castChange('isMediaLoaded', false);
    },
    endFromTv: castHangUp,
  });

  // ---------- Saving to this device (saved.js) ----------
  // Jellyfin's file download (/Items/<id>/Download, which carries on from a byte with Range and
  // If-Range) and its MP4 copy (/Videos/<id>/stream.mp4, made as it's sent: no length, no Range),
  // sent in 64 KB pieces so a pause has something to stop. __mock.saved.body (a Blob, or anything
  // with arrayBuffer(): the demo's clip) replaces the bytes, which are otherwise a counting pattern
  // of .size bytes (a third of that for a copy);
  // .delay is the wait between pieces in ms; .requests lists what was asked, with the range and
  // whether the sign-in came in the header.
  const saved = { body: null, size: 3e6, delay: 40, requests: [] };
  const savedPattern = n => { const b = new Uint8Array(n); for (let k = 0; k < n; k++) b[k] = k % 251; return b; };
  async function savedFetch(url, opts, kind) {
    const h = new Headers(opts.headers || {});
    saved.requests.push({ url, kind, range: h.get('Range') || '', ifRange: h.get('If-Range') || '',
      signedIn: /^MediaBrowser .*Token="[^"]+"/.test(h.get('Authorization') || '') });
    if (net.down || navigator.onLine === false) throw new TypeError('Failed to fetch');
    await new Promise(r => setTimeout(r, 60));
    if (opts.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (!/Token="[^"]+"/.test(h.get('Authorization') || '')) return new Response('', { status: 401 });
    if (kind === 'file' && mockFlag('mock:noContentDownloads')) return new Response('', { status: 403 });
    const all = saved.body ? new Uint8Array(await saved.body.arrayBuffer()) : savedPattern(kind === 'file' ? saved.size : Math.round(saved.size / 3));
    const etag = '"mock-file-1"';
    const m = kind === 'file' && /^bytes=(\d+)-$/.exec(h.get('Range') || '');
    const from = m && (!h.get('If-Range') || h.get('If-Range') === etag) ? +m[1] : 0;
    if (from && from >= all.length) return new Response('', { status: 416, headers: { 'Content-Range': `bytes */${all.length}` } });
    const part = all.subarray(from);
    let at = 0;
    const body = new ReadableStream({
      async pull(ctl) {
        await new Promise(r => setTimeout(r, saved.delay));
        try {
          if (opts.signal?.aborted) return ctl.error(new DOMException('Aborted', 'AbortError'));
          if (net.down || navigator.onLine === false) return ctl.error(new TypeError('network error'));
          if (at >= part.length) return ctl.close();
          ctl.enqueue(part.slice(at, at + 65536));
          at += 65536;
        } catch {
          // the reader let go (a pause or a cancel)
        }
      },
    });
    const headers = kind === 'file'
      ? { 'Content-Type': 'video/mp4', 'Content-Length': String(part.length), 'Accept-Ranges': 'bytes', ETag: etag, 'Last-Modified': 'Sun, 01 Nov 2026 10:00:00 GMT' }
      : { 'Content-Type': 'video/mp4' };
    if (from) headers['Content-Range'] = `bytes ${from}-${all.length - 1}/${all.length}`;
    return new Response(body, { status: from ? 206 : 200, headers });
  }

  // Hooks for the browser tests: finish a download, or complete a request, right away.
  window.__mock = {
    tools,
    vpn,
    files,
    syncplay,
    finishDownload(id) { const t = trList.find(x => x.id === id); t.done = t.size; t.status = 6; },
    completeRequest(id) { const r = seerrRequests.find(x => x.id === id); r.status = 5; r.media = { tmdbId: r.media.tmdbId, status: 5 }; r.updatedAt = new Date().toISOString(); },
    sys,
    net,
    who,
    perms,
    accounts,
    seerrUser,
    seerrUsers,
    seerrJobs,
    seerrJobsProxy,
    seerrJobLog,
    seerrCaches,
    passwordsSet,
    auth,
    qc,
    gpu: GPU,
    auto,
    autoStatus,
    autoImport,
    disksReport,
    encoding: () => encoding,
    nyaa,
    seadex,
    airing,
    trace,
    games,
    tv,
    updates: UPDATES,
    cast: castMock,
    reports,
    saved,
  };

  // Like Jellyfin 10.11+ on a new install (legacy authorization off): the older sign-in forms
  // (X-Emby-Authorization, X-Emby-Token, ?api_key=) get 401, here for every server address, and
  // say so in the console so the browser tests catch any leftover. Pictures and videos can't be
  // refused this way, so an api_key= in their address is reported the same way (see below).
  const oldSignIn = (url, opts) => {
    const h = opts.headers || {};
    const names = Object.keys(h instanceof Headers ? Object.fromEntries(h) : h).map(k => k.toLowerCase());
    return names.includes('x-emby-authorization') || names.includes('x-emby-token') || /[?&]api_key=/i.test(url)
      || /^Emby /i.test((h instanceof Headers ? h.get('Authorization') : h.Authorization) || '');
  };
  const SERVER = /^\/(jf|auth|tr|status|nyaa|seadex|trace|games|tv|seerr-jobs|airing)\//;
  const realFetch = window.fetch;
  window.fetch = async (url, opts = {}) => {
    if (typeof url === 'string' && SERVER.test(url) && oldSignIn(url, opts)) {
      console.error(`mock: old Jellyfin sign-in form refused: ${url.split('?')[0]}`);
      return new Response('', { status: 401 });
    }
    if (url === '/status/autoupdate.json' || url === '/status/autoimport.json' || url === '/status/disks.json') return sysFetch(url, opts);
    if (url === '/status/updates.json') {
      if (sys.down) throw new TypeError('Failed to fetch');
      return new Response(JSON.stringify(UPDATES), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url === '/status/me') return sysJson(who);
    if (url === '/status/seerr-jobs.log') {
      if (!who.admin) return new Response('', { status: 403 });
      return seerrJobLog.length ? new Response(seerrJobLog.join('\n') + '\n', { status: 200, headers: { 'Content-Type': 'text/plain' } }) : new Response('', { status: 404 });
    }
    if (typeof url === 'string' && url.startsWith('/seerr-jobs/')) {
      await new Promise(r => setTimeout(r, 80));
      return seerrJobsFetch(url, (opts.method || 'GET').toUpperCase());
    }
    if (typeof url === 'string' && url.startsWith('/auth/')) {
      if (net.down || navigator.onLine === false) throw new TypeError('Failed to fetch');
      await new Promise(r => setTimeout(r, 60));
      return authFetch(url, opts);
    }
    // The VPN's status: the details for admins at home, on and up for anyone who sees downloads.
    // Neither is there while it's off (nginx's 404).
    if (url === '/status/vpn.json') {
      if (!who.admin) return new Response('', { status: 403 });
      return vpn.state === 'on' ? sysJson(vpnReport()) : new Response('', { status: 404 });
    }
    if (url === '/tr/view/vpn') {
      if (who.downloads === 'none') return new Response('', { status: 403 });
      return vpn.state === 'on' ? sysJson({ on: true, up: vpn.up, checked: new Date(Date.now() - 5e3).toISOString() }) : new Response('', { status: 404 });
    }
    if (url === '/tr/view/list' || url === '/tr/view/session') {
      if (who.downloads === 'none') return new Response('', { status: 403 });
      // Like nginx: whatever was sent, Transmission is asked the one fixed question.
      const body = JSON.stringify({ method: url.endsWith('list') ? 'torrent-get' : 'session-get', arguments: {} });
      return trFetch({ ...opts, body });
    }
    if (typeof url === 'string' && url.startsWith('/status/tools/')) {
      await new Promise(r => setTimeout(r, 60));
      return toolsFetch(url, opts);
    }
    if (typeof url === 'string' && url.startsWith('/status/system')) {
      await new Promise(r => setTimeout(r, 60));
      return sysFetch(url, opts);
    }
    if (typeof url === 'string' && /^\/jf\/Videos\/\w+\/\w+\/Subtitles\/\d+\/Stream\.ass/.test(url)) {
      return new Response(ASS_FILE, { status: 200, headers: { 'Content-Type': 'text/x-ssa' } });
    }
    if (typeof url === 'string' && url.startsWith('/games/')) {
      await new Promise(r => setTimeout(r, 40));
      return gamesFetch(url, opts);
    }
    if (typeof url === 'string' && url.startsWith('/tv/')) return tvFetch(url, opts);
    if (typeof url === 'string' && url.startsWith('/nyaa/rss')) {
      await new Promise(r => setTimeout(r, 80));
      return nyaaFetch(url);
    }
    if (typeof url === 'string' && url.startsWith('/seadex/entries')) {
      await new Promise(r => setTimeout(r, 60));
      return seadexFetch(url);
    }
    if (typeof url === 'string' && url.startsWith('/airing/')) {
      if (net.down) throw new TypeError('Failed to fetch');
      await new Promise(r => setTimeout(r, url.startsWith('/airing/cover/') ? 30 : 80));
      return airingFetch(url, opts);
    }
    if (url === '/trace/search') {
      await new Promise(r => setTimeout(r, 120));
      return traceFetch(opts);
    }
    if (url === '/tr/') {
      if (who.downloads !== 'manage') return new Response('', { status: 403 });
      await new Promise(r => setTimeout(r, 60));
      return trFetch(opts);
    }
    // Saving to this device (saved.js): the file, the MP4 copy, WebVTT subtitles and the poster.
    if (typeof url === 'string' && /^\/jf\/Items\/\w+\/Download(\?|$)/.test(url)) return savedFetch(url, opts, 'file');
    if (typeof url === 'string' && /^\/jf\/Videos\/\w+\/stream\.mp4\?/.test(url)) return savedFetch(url, opts, 'copy');
    if (typeof url === 'string' && /^\/jf\/Videos\/\w+\/\w+\/Subtitles\/\d+\/Stream\.vtt/.test(url)) {
      if (net.down || navigator.onLine === false) throw new TypeError('Failed to fetch');
      const n = url.match(/Subtitles\/(\d+)\//)[1];
      return new Response(`WEBVTT\n\n00:00:00.500 --> 00:00:30.000\nStand-in subtitle, track ${n}\n`, { status: 200, headers: { 'Content-Type': 'text/vtt' } });
    }
    if (typeof url === 'string' && /^\/jf\/Items\/\w+\/Images\/Primary/.test(url)) {
      if (net.down || navigator.onLine === false) throw new TypeError('Failed to fetch');
      const id = url.match(/^\/jf\/Items\/(\w+)\//)[1];
      return new Response(artSvg(items[id] || {}), { status: 200, headers: { 'Content-Type': 'image/svg+xml' } });
    }
    if (typeof url === 'string' && url.startsWith('/jf/Playback/BitrateTest')) {
      // The bandwidth test: the body is just filler bytes.
      await new Promise(r => setTimeout(r, 40));
      return new Response(new Uint8Array(+new URL(url.slice(3), location.origin).searchParams.get('size') || 0), { status: 200 });
    }
    const seerr = typeof url === 'string' && url.startsWith('/seerr/api/v1/');
    if (typeof url !== 'string' || (!url.startsWith('/jf/') && !seerr)) return realFetch(url, opts);
    // The pretend network: about 120 ms, with a little wander. __mock.net slows or cuts it, and so
    // does the browser going offline (the browser tests' setOffline).
    if (net.down || navigator.onLine === false) throw new TypeError('Failed to fetch');
    await new Promise(r => setTimeout(r, 90 + Math.round(Math.random() * 60) + net.lag));
    if (opts.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const method = (opts.method || 'GET').toUpperCase();
    if (seerr) return seerrFetch(new URL(url.slice('/seerr/api/v1'.length), location.origin), method, opts.body ? JSON.parse(opts.body) : {});
    const u = new URL(url.slice(3), location.origin);
    const sent = opts.body ? JSON.parse(opts.body) : {};
    // Like nginx: with the sign-in service installed, Jellyfin's own password sign-in is refused.
    if (!auth.missing && /^\/Users\/(AuthenticateByName|[^/]+\/Authenticate)\/*$/i.test(u.pathname)) return new Response('', { status: 403 });
    if (method === 'POST' && /^\/Sessions\/Playing(\/|$)/.test(u.pathname)) reports.push({ path: u.pathname, body: sent });
    const quick = qcFetch(method, u, sent, opts);
    if (quick) return quick;
    for (const [m, re, fn] of routes) {
      const match = method === m && u.pathname.match(re);
      if (match) {
        const out = fn(u.searchParams, match, sent);
        if (out instanceof Response) return out;
        return out === undefined ? new Response('', { status: 404 }) : new Response(JSON.stringify(out), { status: 200 });
      }
    }
    return new Response('', { status: 204 });
  };

  // ---------- Artwork ----------
  // A generated SVG per item instead of Jellyfin's image endpoints and TMDB posters.

  const art = i => `url("data:image/svg+xml,${encodeURIComponent(artSvg(i))}")`;
  function artSvg(i) {
    const [a, b] = C[i.c ?? 0];
    const n = i.c ?? 0;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 600" preserveAspectRatio="xMidYMid slice">
      <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient></defs>
      <rect width="400" height="600" fill="url(#g)"/>
      ${i.Type === 'Person'
        ? '<circle cx="200" cy="230" r="90" fill="#fff" opacity=".22"/><rect x="80" y="340" width="240" height="260" rx="120" fill="#fff" opacity=".18"/>'
        : `<circle cx="${120 + n * 25}" cy="220" r="${90 + n * 6}" fill="#fff" opacity=".18"/><rect x="0" y="380" width="400" height="220" fill="#000" opacity=".25"/>`}</svg>`;
    return svg;
  }
  const fix = el => {
    const s = el.getAttribute && el.getAttribute('style');
    const jf = s && s.match(/\/jf\/Items\/(\w+)\//);
    const poster = s && s.match(/image\.tmdb\.org\/t\/p\/\w+\/mock-(\d+)\.jpg/);
    if (jf) el.style.backgroundImage = art(items[jf[1]] || {});
    else if (poster) el.style.backgroundImage = art({ c: +poster[1] });
  };
  // A picture, video or subtitle address with the old api_key= would get 401 from Jellyfin 10.11+.
  const oldKey = el => {
    const s = `${el.getAttribute?.('style') || ''} ${el.getAttribute?.('src') || ''}`;
    if (/\/jf\/[^"')\s]*[?&]api_key=/i.test(s)) console.error(`mock: old Jellyfin sign-in form (api_key=) in <${el.tagName.toLowerCase()}>`);
  };
  new MutationObserver(muts => muts.forEach(m => {
    if (m.type === 'attributes') { oldKey(m.target); return; }
    m.addedNodes.forEach(n => {
      if (n.nodeType !== 1) return;
      oldKey(n); fix(n);
      n.querySelectorAll('[style],[src]').forEach(el => { oldKey(el); fix(el); });
    });
  })).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'src'] });

  if (!/login/.test(location.search)) localStorage.setItem('session', JSON.stringify({ token: 't', userId: 'u', name: 'Test User' }));
  else localStorage.removeItem('session');
})();
