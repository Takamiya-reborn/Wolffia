import "./style.css";
import { dom } from "./js/dom.js";
import { refreshIcons } from "./js/icons.js";
import { formatTime } from "./js/utils.js";
import { visualToLayout, setUiZoom } from "./js/zoom.js";
import { createLyricsController } from "./js/lyrics.js";
import { setupOverlayScrollbar } from "./js/scrollbar.js";

const SEEK_STEP = 5;
const RIGHT_ARROW_HOLD_DELAY = 300;
const VOLUME_STEP = 0.05;
const TITLE_FADE_WIDTH = 28;
// 列表宽度拖拽范围使用视口比例，避免窗口缩放时与固定像素边界冲突
const LIST_MIN_RATIO = 0.2;
const LIST_MAX_RATIO = 0.5;
const LIST_RESIZE_STEP = 16;
const ALBUM_ART_EXTENSIONS = new Set(["mp3", "flac", "m4a"]);
// 视频由 WebView2 (Chromium) 解码：mp4/webm 原生支持，
// mkv/mov 取决于内置编解码器，不支持时走 onerror 自动跳歌
const VIDEO_EXTENSIONS = new Set(["mp4", "m4v", "webm", "mkv", "mov"]);

let songs = [];
let loopMode = "once";
let currentIdx = -1;
let lastVolume = 1;
let serverPort = 0;
let selectingFolder = false;
let directoryVersion = 0;
let songsByDirectory = new Map();
let contextMenuPath = null;
// 随机播放的洗牌队列：shuffleDir 记录队列对应的目录，
// shuffleQueue 保存该目录洗牌后的待播索引（Fisher-Yates），
// 一轮播完才重新洗牌，保证每首歌在一轮内恰好播放一次
let shuffleDir = null;
let shuffleQueue = [];
let artworkMode = false;
let videoMode = false;
let rightArrowHoldTimer = null;
let rightArrowLongPress = false;
let playbackRate = 1;
let playbackRateBeforeRightArrowHold = 1;

const {
  media,
  list,
  listResizer,
  listCollapseToggle,
  listFooter,
  volume,
  volumeValue,
  volumeControl,
  volumePopup,
  duration,
  progress,
  lyricsBg,
  lyricsArea,
  lyricsArtToggle,
  pinToggle,
  fullscreenToggle,
  lyricsWrapper: wrapper,
  lyricsContainer,
  playToggle,
  muteToggle,
  currentTime,
  playlist,
  playlistCount,
  playlistName,
  songsScrollbar,
  songsScrollbarThumb,
  loopModeToggle,
  songContextMenu,
  titleContextMenu,
  playbackRateMenu,
  playbackRateToggle,
  playbackRateOptions,
  playbackRateIndicator,
  playerHeader,
  currentTitle,
  titleText,
  gainInput,
  gainLabels,
} = dom;

// 增益走 Web Audio（createMediaElementSource）时，无 CORS 头的跨源媒体会被
// 强制静音；媒体源在 127.0.0.1 与页面跨源，必须以 CORS 模式加载，
// 服务器侧已返回 Access-Control-Allow-Origin: *
media.crossOrigin = "anonymous";

// —— 窗口尺寸自适应：整体等比缩放 UI（transform: scale）——
// 设计基准与硬边界：缩放倍率只取决于窗口的 CSS 尺寸（OS 的 DPI 缩放
// 已折算在内），同分辨率下所有设备观感一致
const UI_BASE_WIDTH = 1280; // 设计基准
const UI_BASE_HEIGHT = 720;
const UI_ZOOM_MIN = 1; // 小于基准的窗口不再缩小，交给弹性布局
const UI_ZOOM_MAX = 1.25; // 放大上限：最大化与基准差距可控，观感一致

function applyUiZoom() {
  const scale = Math.min(
    Math.max(
      Math.min(
        window.innerWidth / UI_BASE_WIDTH,
        window.innerHeight / UI_BASE_HEIGHT,
      ),
      UI_ZOOM_MIN,
    ),
    UI_ZOOM_MAX,
  );
  setUiZoom(scale);
  document.documentElement.style.setProperty("--ui-zoom", String(scale));
}
applyUiZoom();
window.addEventListener("resize", applyUiZoom);
const lyrics = createLyricsController({ wrapper, container: lyricsContainer });
setupOverlayScrollbar({
  scroller: playlist,
  track: songsScrollbar,
  thumb: songsScrollbarThumb,
});

function setArtworkMode(enabled) {
  artworkMode = enabled;
  lyricsArea.classList.toggle("is-artwork-mode", artworkMode);
  lyricsArtToggle.setAttribute("aria-pressed", artworkMode);
  lyricsArtToggle.setAttribute(
    "aria-label",
    artworkMode ? "显示歌词" : "显示专辑图",
  );
  lyricsArtToggle.title = artworkMode ? "显示歌词" : "显示专辑图";
}

lyricsArtToggle.onclick = () => {
  setArtworkMode(!artworkMode);
};

function isVideoPath(path) {
  const ext = path.substring(path.lastIndexOf(".") + 1).toLowerCase();
  return VIDEO_EXTENSIONS.has(ext);
}

function setVideoMode(enabled) {
  videoMode = enabled;
  lyricsArea.classList.toggle("is-video-mode", enabled);
  // 专辑图开关移到了标题栏，视频态也要打到 header 上才能隐藏它
  playerHeader.classList.toggle("is-video-mode", enabled);
  // 全屏入口只对视频开放，音乐与空状态时禁用；
  // 歌单自动切到音乐时顺带退出全屏，避免黑屏全屏残留
  fullscreenToggle.disabled = !enabled;
  if (!enabled && document.fullscreenElement) document.exitFullscreen();
}

// —— 视频全屏——
// 直接对 video 元素请求全屏：其余 UI 全部不渲染，画面原生铺满整块屏幕；
// 控制栏随之消失，点画面、按 Esc 或 F 退出
function toggleFullscreen() {
  if (document.fullscreenElement) {
    document.exitFullscreen();
  } else {
    media.requestFullscreen().catch(() => {});
  }
}

fullscreenToggle.onclick = toggleFullscreen;

// 全屏时整个 UI 都不在画面上了，点视频即退出
media.onclick = () => {
  if (document.fullscreenElement === media) document.exitFullscreen();
};

document.addEventListener("fullscreenchange", () => {
  const fullscreen = Boolean(document.fullscreenElement);
  fullscreenToggle.setAttribute("aria-pressed", String(fullscreen));
  fullscreenToggle.setAttribute(
    "aria-label",
    fullscreen ? "退出全屏 (F)" : "全屏 (F)",
  );
  fullscreenToggle.title = fullscreen ? "退出全屏 (F)" : "全屏 (F)";
  // 元素全屏只覆盖 WebView2 控件区域，无边框全屏由后端同步切换原生窗口；
  // Esc 退出时也走这里，保证两层全屏状态一致
  try {
    window.pywebview.api.set_native_fullscreen(fullscreen).catch(() => {});
  } catch {
    // 后端未就绪时退化为仅 WebView 内全屏
  }
});

// —— Electron 自绘标题栏(pywebview 下 window.electronWindow 不存在,整段跳过)——
const electronWindow = window.electronWindow;

if (electronWindow) {
  const titlebar = document.getElementById("titlebar");
  document.getElementById("win-minimize").onclick = () =>
    electronWindow.minimize();
  document.getElementById("win-maximize").onclick = () =>
    electronWindow.toggleMaximize();
  document.getElementById("win-close").onclick = () => electronWindow.close();

  // 拖拽区双击 = 最大化/还原(Windows 标题栏习惯);按钮自身 no-drag,不触发
  titlebar.addEventListener("dblclick", (event) => {
    if (!event.target.closest(".win-btn")) electronWindow.toggleMaximize();
  });

  electronWindow.onMaximizeChange((maximized) => {
    titlebar.dataset.maximized = String(maximized);
  });
  electronWindow.isMaximized().then((maximized) => {
    titlebar.dataset.maximized = String(maximized);
  });
  // 原生全屏时隐藏标题栏(setFullScreen 不触发 DOM fullscreenchange,由主进程回推)
  electronWindow.onFullscreenChange((fullscreen) => {
    document.documentElement.classList.toggle("window-fullscreen", fullscreen);
  });
}

// —— 窗口置顶——
let alwaysOnTop = false;

function setPinUI(pinned) {
  alwaysOnTop = pinned;
  pinToggle.classList.toggle("is-pinned", pinned);
  pinToggle.setAttribute("aria-pressed", pinned);
  pinToggle.setAttribute("aria-label", pinned ? "取消窗口置顶" : "窗口置顶");
  pinToggle.title = pinned ? "取消窗口置顶" : "窗口置顶";
}

pinToggle.onclick = async () => {
  const next = !alwaysOnTop;
  try {
    const applied = await window.pywebview.api.set_always_on_top(next);
    // 后端未就绪或置顶失败（返回 false）时保持原状态，UI 与实际行为一致
    if (!applied) return;
  } catch {
    return;
  }
  setPinUI(next);
};

let progressDragging = false;
// 歌曲在拖动进度条期间自然播完时置位，等松手提交 seek 后再恢复播放
let endedWhileDragging = false;
// 连续加载失败的歌曲数：超过阈值说明服务器已不可用，不再自动跳歌
let consecutiveErrors = 0;
let volumeBubbleTimer = 0;
let listResizing = false;
let listCollapsed = false;

// —— 播放列表收起/展开——
function setListCollapsed(collapsed) {
  listCollapsed = collapsed;
  document.body.classList.toggle("is-list-collapsed", collapsed);
  listCollapseToggle.setAttribute("aria-pressed", String(collapsed));
  listCollapseToggle.setAttribute(
    "aria-label",
    collapsed ? "展开播放列表" : "收起播放列表",
  );
  listCollapseToggle.title = collapsed ? "展开播放列表" : "收起播放列表";
  // 宽度有过渡动画，结束时再测量标题是否溢出，避免按中间态误判
  setTimeout(updateTitleMarquee, 250);
}

listCollapseToggle.onclick = () => setListCollapsed(!listCollapsed);

// 底部问题反馈链接交系统浏览器打开：pywebview/Electron 里 target=_blank
// 会变成应用内弹窗，拦截后走 open_url（preload 转发，与后端方法名一致）
listFooter.onclick = (event) => {
  event.preventDefault();
  const url = listFooter.href;
  if (window.pywebview?.api?.open_url) {
    window.pywebview.api.open_url(url).catch(() => {});
  } else {
    window.open(url, "_blank", "noopener,noreferrer");
  }
};

function setTitle(text) {
  titleText.innerText = text;
  updateTitleMarquee();
}

// 测量歌名是否溢出标题栏；溢出时标记为可滚动（悬停触发），
// 振幅 = 溢出量 + 渐隐遮罩宽度，让歌名结尾滚出渐隐区、完整露出后再折返
function updateTitleMarquee() {
  const overflow = titleText.scrollWidth - currentTitle.clientWidth;
  if (overflow > 2) {
    currentTitle.classList.add("is-overflowing");
    currentTitle.style.setProperty(
      "--marquee-amplitude",
      `${overflow + TITLE_FADE_WIDTH}px`,
    );
    // 滚动全程约 4 倍振幅，按此换算时长，下限 6s 避免短溢出时闪动
    currentTitle.style.setProperty(
      "--marquee-duration",
      `${Math.max(6, overflow / 20)}s`,
    );
  } else {
    currentTitle.classList.remove("is-overflowing");
  }
}

progress.addEventListener("pointerdown", () => {
  progressDragging = true;
});
window.addEventListener("pointerup", () => {
  progressDragging = false;
});
window.addEventListener("pointercancel", () => {
  progressDragging = false;
});

// —— 列表宽度拖拽——
// 入参为视觉像素（rect/clientX）；--list-width 在缩放坐标系里，
// 须除回倍率，否则每次回写都会按倍率复利变宽
function setListWidth(visualWidth) {
  const viewportWidth = window.innerWidth;
  const lower = viewportWidth * LIST_MIN_RATIO;
  const upper = viewportWidth * LIST_MAX_RATIO;
  const clamped = Math.min(Math.max(visualWidth, lower), upper);
  list.style.setProperty(
    "--list-width",
    `${(visualToLayout(clamped) / viewportWidth) * 100}vw`,
  );
}

listResizer.addEventListener("pointerdown", (event) => {
  listResizing = true;
  // 捕获指针，快速拖动时事件仍派发到手柄而非穿透到列表/歌词区
  listResizer.setPointerCapture(event.pointerId);
  document.body.classList.add("is-resizing-list");
});

listResizer.addEventListener("pointermove", (event) => {
  if (listResizing) setListWidth(event.clientX);
});

function endListResize() {
  listResizing = false;
  document.body.classList.remove("is-resizing-list");
}

listResizer.addEventListener("pointerup", endListResize);
listResizer.addEventListener("pointercancel", endListResize);

// 双击复位到默认宽度
listResizer.addEventListener("dblclick", () => {
  setListWidth(window.innerWidth * LIST_MIN_RATIO);
});

// 键盘微调宽度；阻止冒泡，避免触发全局的快进/后退
listResizer.addEventListener("keydown", (event) => {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  event.preventDefault();
  event.stopPropagation();
  const delta =
    event.key === "ArrowRight" ? LIST_RESIZE_STEP : -LIST_RESIZE_STEP;
  setListWidth(list.getBoundingClientRect().width + delta);
});

// 增益徽标的存活定时器（非 null 表示徽标正在显示增益而非音量百分比）
let gainBadgeTimer = null;

function updatePlayerState() {
  const hasDuration = Number.isFinite(media.duration) && media.duration > 0;
  if (progressDragging) {
    // 拖动中：进度、时间跟随滑块，不回写 media 的滞后状态
    const sliderValue = Number(progress.value);
    progress.style.setProperty("--progress", `${sliderValue}%`);
    currentTime.innerText = formatTime(
      hasDuration ? (sliderValue / 100) * media.duration : 0,
    );
  } else {
    const percentage = hasDuration
      ? (media.currentTime / media.duration) * 100
      : 0;
    progress.value = percentage;
    progress.style.setProperty("--progress", `${percentage}%`);
    currentTime.innerText = formatTime(media.currentTime);
  }
  duration.innerText = formatTime(media.duration);
  const isPlaying = !media.paused;
  playerHeader.classList.toggle("is-playing", isPlaying);
  playToggle.classList.toggle("is-playing", isPlaying);
  playToggle.setAttribute("aria-label", isPlaying ? "暂停" : "播放");
  playToggle.title = isPlaying ? "暂停 (空格)" : "播放 (空格)";
  const volumePercentage = media.muted ? 0 : media.volume * 100;
  volume.value = volumePercentage / 100;
  volume.style.setProperty("--volume", `${volumePercentage}%`);
  // 增益徽标存活期间不覆盖文案（徽标显示的是增益而非音量百分比）
  if (!gainBadgeTimer)
    volumeValue.innerText = `${Math.round(volumePercentage)}%`;
  const isMuted = media.muted || media.volume === 0;
  muteToggle.classList.toggle("is-muted", isMuted);
  muteToggle.setAttribute("aria-label", isMuted ? "取消静音" : "静音");
  muteToggle.setAttribute("aria-pressed", isMuted);
  muteToggle.title = isMuted ? "取消静音 (M)" : "静音 (M)";
  updateTrayMenu();
}

let lastTrayState = null;
function updateTrayMenu() {
  const api = window.pywebview?.api;
  if (typeof api?.set_tray_state !== "function") return;

  const isPlaying = !media.paused;
  const isMuted = media.muted || media.volume === 0;
  const nextState = `${isPlaying}:${isMuted}`;
  if (nextState === lastTrayState) return;
  lastTrayState = nextState;
  api.set_tray_state(isPlaying, isMuted).catch(console.error);
}

media.addEventListener("play", updateTrayMenu);
media.addEventListener("pause", updateTrayMenu);
media.addEventListener("volumechange", updateTrayMenu);
window.addEventListener("pywebviewready", updateTrayMenu, { once: true });

function initData(songsData, port) {
  songs = songsData;
  serverPort = port;
  songsByDirectory = new Map();
  songs.forEach((song, index) => {
    const directory = song.path.substring(0, song.path.lastIndexOf("/"));
    if (!songsByDirectory.has(directory)) songsByDirectory.set(directory, []);
    songsByDirectory.get(directory).push(index);
  });
  // 歌单已重建，旧的洗牌队列索引失效
  shuffleDir = null;
  shuffleQueue = [];
  const container = document.getElementById("songs");
  container.innerHTML = "";
  const root = { directories: new Map(), songs: [] };
  songs.forEach((song, index) => {
    const parts = song.path.split("/");
    let node = root;
    parts.slice(0, -1).forEach((directory) => {
      if (!node.directories.has(directory)) {
        node.directories.set(directory, {
          directories: new Map(),
          songs: [],
        });
      }
      node = node.directories.get(directory);
    });
    node.songs.push({ song, index });
  });
  renderTree(root, container);
  playlistCount.innerText = String(songs.length);
}

function renderTree(node, container, parentPath = "") {
  node.directories.forEach((directoryNode, name) => {
    const directoryPath = parentPath ? `${parentPath}/${name}` : name;
    const chevron = document.createElement("i");
    const folderIcon = document.createElement("i");
    const children = document.createElement("div");
    const directory = document.createElement("div");
    const toggle = document.createElement("button");
    const folderName = document.createElement("span");
    const childrenInner = document.createElement("div");

    directory.className = "directory-node";
    toggle.className =
      "directory-toggle flex w-full cursor-pointer items-center gap-2 border-0 bg-transparent py-2.5 pr-3 pl-2.5 text-left text-[13px] font-medium leading-[1.4] text-[#a4aca2] hover:bg-[rgba(215,221,214,0.07)] hover:text-[#eef1ea]";
    toggle.type = "button";

    chevron.className =
      "directory-chevron block h-[13px] w-[13px] shrink-0 text-[var(--faint)] transition-transform duration-150";
    chevron.dataset.lucide = "chevron-right";
    chevron.setAttribute("aria-hidden", "true");

    folderIcon.className =
      "block h-3.5 w-3.5 shrink-0 text-[var(--accent)] opacity-75";
    folderIcon.dataset.lucide = "folder";
    folderIcon.setAttribute("aria-hidden", "true");

    folderName.className =
      "min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap";
    folderName.innerText = name;

    toggle.append(chevron, folderIcon, folderName);

    children.className = "collapsible-wrapper";
    childrenInner.className = "collapsible-inner";

    let rendered = false;
    toggle.onclick = () => {
      if (!rendered) {
        renderTree(directoryNode, childrenInner, directoryPath);
        rendered = true;
      }
      const isExpanded = children.classList.toggle("expanded");
      toggle.classList.toggle("expanded", isExpanded);
    };
    toggle.oncontextmenu = (event) => {
      event.preventDefault();
      event.stopPropagation();
      contextMenuPath = directoryPath;
      openSongContextMenu(event.clientX, event.clientY);
    };

    children.appendChild(childrenInner);
    directory.append(toggle, children);
    container.appendChild(directory);
  });

  // pl-[31px] = pl-2.5(10px) + chevron(13px) + gap(8px)，让 music 图标与 folder 图标列对齐；
  // 若调整图标尺寸或间距，需同步修改此值
  node.songs.forEach(({ song, index }) => {
    const item = document.createElement("div");
    const songIcon = document.createElement("i");
    const songName = document.createElement("span");

    item.className =
      "song-item flex w-full cursor-pointer items-center gap-2 border-0 bg-transparent py-2.5 pr-3 pl-[31px] text-left text-[13px] leading-[1.4] text-[var(--muted)] hover:bg-[rgba(215,221,214,0.055)] hover:text-[#eef1ea]";
    item.id = "item-" + index;

    songIcon.className =
      "block h-3.5 w-3.5 shrink-0 text-[var(--faint)] opacity-80";
    songIcon.dataset.lucide = "music";
    songIcon.setAttribute("aria-hidden", "true");

    songName.className =
      "min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap";
    songName.innerText = song.name;

    item.append(songIcon, songName);
    item.title = song.path;
    item.onclick = () => playSong(index);
    item.oncontextmenu = (event) => {
      event.preventDefault();
      contextMenuPath = song.path;
      openSongContextMenu(event.clientX, event.clientY);
    };
    container.appendChild(item);
  });

  refreshIcons(container);
}

function closeSongContextMenu() {
  songContextMenu.hidden = true;
  contextMenuPath = null;
}

// 通用右键菜单定位：弹出前先关闭其它菜单，并夹紧到视口内（四周留 8px 边距）
// 注意：不能无脑调用 closeSongContextMenu()——打开歌曲菜单本身时会把它刚记录的 contextMenuPath 清掉，
// 导致"在资源管理器打开/属性"因 path 为空而失效
function openContextMenu(menu, clientX, clientY) {
  if (menu !== songContextMenu) closeSongContextMenu();
  if (menu !== titleContextMenu) titleContextMenu.hidden = true;
  menu.hidden = false;
  // 菜单尺寸与光标坐标都是视觉像素，钳制后换算到布局坐标系再写入
  const menuRect = menu.getBoundingClientRect();
  const left = Math.min(clientX, window.innerWidth - menuRect.width - 8);
  const top = Math.min(clientY, window.innerHeight - menuRect.height - 8);
  menu.style.left = `${visualToLayout(Math.max(8, left))}px`;
  menu.style.top = `${visualToLayout(Math.max(8, top))}px`;
}

function openSongContextMenu(clientX, clientY) {
  openContextMenu(songContextMenu, clientX, clientY);
}

songContextMenu.onclick = async (event) => {
  const action = event.target.closest("[data-action]")?.dataset.action;
  if (!action || !contextMenuPath) return;

  const selectedPath = contextMenuPath;
  closeSongContextMenu();
  if (action === "open-in-explorer") {
    await window.pywebview.api.open_in_explorer(selectedPath);
  } else if (action === "show-properties") {
    await window.pywebview.api.show_properties(selectedPath);
  }
};

document.addEventListener("click", (event) => {
  if (!songContextMenu.hidden && !songContextMenu.contains(event.target)) {
    closeSongContextMenu();
  }
  if (!titleContextMenu.hidden && !titleContextMenu.contains(event.target)) {
    titleContextMenu.hidden = true;
  }
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    closeSongContextMenu();
    titleContextMenu.hidden = true;
  }
});

// 标题栏右键菜单：歌名过长时划词选不全，改为直接整名复制
currentTitle.oncontextmenu = (event) => {
  event.preventDefault();
  titleContextMenu.hidden = true;
  openContextMenu(titleContextMenu, event.clientX, event.clientY);
};

titleContextMenu.onclick = async (event) => {
  const action = event.target.closest("[data-action]")?.dataset.action;
  if (action !== "copy-title") return;

  const selectedTitle = titleText.innerText;
  titleContextMenu.hidden = true;
  try {
    await navigator.clipboard.writeText(selectedTitle);
  } catch {
    // 回退方案：clipboard API 在部分 webview 环境不可用时走 execCommand
    const helper = document.createElement("textarea");
    helper.value = selectedTitle;
    document.body.appendChild(helper);
    helper.select();
    document.execCommand("copy");
    helper.remove();
  }
};

lyricsArea.ondblclick = async (event) => {
  if (event.target.closest("button")) return;
  if (selectingFolder) return;
  selectingFolder = true;
  const previousTitle = titleText.innerText;
  setTitle("请选择音乐文件夹");
  try {
    const result = await window.pywebview.api.select_folder();
    if (result) {
      directoryVersion += 1;
      currentIdx = -1;
      media.pause();
      media.removeAttribute("src");
      media.load();
      setVideoMode(false);
      lyrics.render([]);
      lyricsArea.classList.add("is-no-art");
      lyricsArea.classList.remove("is-unpicked");
      setArtworkMode(artworkMode);
      lyricsBg.classList.remove("is-visible");
      lyricsBg.style.backgroundImage = "";
      initData(result.songs, result.port);
      // 侧栏标题显示所选目录名（VSCode 风格），悬停可看完整路径
      playlistName.innerText = result.name || "播放列表";
      playlistName.title = result.folder || result.name || "播放列表";
      setTitle("请选择歌曲");
      playerHeader.classList.remove("has-song");
    } else {
      setTitle(previousTitle);
    }
  } finally {
    selectingFolder = false;
  }
};

async function playSong(idx) {
  if (idx >= songs.length) return;
  currentIdx = idx;
  // 手动点播的歌从洗牌队列中移除，避免刚听过的歌很快又被随机到
  const queuePos = shuffleQueue.indexOf(idx);
  if (queuePos !== -1) shuffleQueue.splice(queuePos, 1);
  document
    .querySelectorAll(".song-item")
    .forEach((item) => item.classList.remove("active"));
  document.getElementById("item-" + idx).classList.add("active");
  setTitle(songs[idx].name);
  playerHeader.classList.add("has-song");

  // 视频模式与歌词/专辑图互斥，画面层显隐由 CSS 按 is-video-mode 切换
  setVideoMode(isVideoPath(songs[idx].path));
  media.src = `http://127.0.0.1:${serverPort}/${encodeURIComponent(songs[idx].path)}`;
  media.play().catch(() => {
    // 快速切歌时上一个 play() 可能被新的加载中断（AbortError），忽略即可
  });

  const version = directoryVersion;
  lyrics.render([]);
  loadLyrics(idx, version);
  loadAlbumArt(idx, version);
}

async function loadLyrics(idx, version) {
  try {
    const loadedLyrics = await window.pywebview.api.get_lyrics(songs[idx].path);
    if (version === directoryVersion && idx === currentIdx)
      lyrics.render(loadedLyrics || []);
  } catch {
    // Missing or unreadable lyric files do not affect playback.
  }
}

async function loadAlbumArt(idx, version) {
  lyricsArea.classList.add("is-no-art");
  lyricsBg.classList.remove("is-visible");
  lyricsBg.style.backgroundImage = "";
  const songPath = songs[idx].path;
  const ext = songPath.substring(songPath.lastIndexOf(".") + 1).toLowerCase();
  if (!ALBUM_ART_EXTENSIONS.has(ext)) return;
  let art = null;
  try {
    art = await window.pywebview.api.get_album_art(songPath);
  } catch {
    return;
  }
  // 请求期间用户可能已切歌，忽略过期结果
  if (version !== directoryVersion || idx !== currentIdx || !art) return;
  lyricsBg.style.backgroundImage = `url("${art}")`;
  lyricsBg.classList.add("is-visible");
  lyricsArea.classList.remove("is-no-art");
}

// 获取当前目录的洗牌队列；目录变化或一轮播完时重新洗牌。
// 重新洗牌时若第一首恰好是当前正在播放的，与第二首交换，避免跨轮连播同一首
function ensureShuffleQueue(directorySongs, directory) {
  if (shuffleDir !== directory || shuffleQueue.length === 0) {
    const queue = [...directorySongs];
    for (let i = queue.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [queue[i], queue[j]] = [queue[j], queue[i]];
    }
    if (queue.length > 1 && queue[0] === currentIdx) {
      [queue[0], queue[1]] = [queue[1], queue[0]];
    }
    shuffleDir = directory;
    shuffleQueue = queue;
  }
  return shuffleQueue;
}

function playNext() {
  if (currentIdx < 0 || currentIdx >= songs.length) return;

  const currentSong = songs[currentIdx];
  const currentPath = currentSong.path;
  const currentDir = currentPath.substring(0, currentPath.lastIndexOf("/"));

  const directorySongs = songsByDirectory.get(currentDir) || [];

  if (directorySongs.length === 0) return;

  switch (loopMode) {
    case "once":
      // 单次播放：播放下一首，如果已经是最后一首则回到第一首但暂停
      const currentPos = directorySongs.indexOf(currentIdx);
      if (currentPos < directorySongs.length - 1) {
        playSong(directorySongs[currentPos + 1]);
      } else {
        // 如果是最后一首，回到第一首但立即暂停
        playSong(directorySongs[0]);
        media.pause();
      }
      break;

    case "loop":
      // 循环播放：播放下一首，如果是最后一首则回到第一首
      const loopCurrentPos = directorySongs.indexOf(currentIdx);
      if (loopCurrentPos < directorySongs.length - 1) {
        playSong(directorySongs[loopCurrentPos + 1]);
      } else {
        playSong(directorySongs[0]);
      }
      break;

    case "one":
      // 单曲循环：重新播放当前这首
      playSong(currentIdx);
      break;

    case "random": {
      // 随机播放：按洗牌队列顺序播放，一轮播完后重新洗牌，
      // 避免纯随机抽取导致总在几首歌之间来回跳
      const queue = ensureShuffleQueue(directorySongs, currentDir);
      playSong(queue.shift());
      break;
    }
  }
}

function updateLoopModeUI() {
  loopModeToggle.classList.remove(
    "is-once",
    "is-looping",
    "is-one",
    "is-random",
  );
  switch (loopMode) {
    case "once":
      loopModeToggle.classList.add("is-once");
      loopModeToggle.setAttribute("aria-label", "单次播放");
      loopModeToggle.title = "单次播放";
      break;
    case "loop":
      loopModeToggle.classList.add("is-looping");
      loopModeToggle.setAttribute("aria-label", "循环播放");
      loopModeToggle.title = "循环播放";
      break;
    case "one":
      loopModeToggle.classList.add("is-one");
      loopModeToggle.setAttribute("aria-label", "单曲循环");
      loopModeToggle.title = "单曲循环";
      break;
    case "random":
      loopModeToggle.classList.add("is-random");
      loopModeToggle.setAttribute("aria-label", "随机播放");
      loopModeToggle.title = "随机播放";
      break;
  }
}

loopModeToggle.onclick = () => {
  // 按照 once -> loop -> one -> random -> once 的顺序切换
  if (loopMode === "once") {
    loopMode = "loop";
  } else if (loopMode === "loop") {
    loopMode = "one";
  } else if (loopMode === "one") {
    loopMode = "random";
  } else {
    loopMode = "once";
  }
  updateLoopModeUI();
};

updateLoopModeUI();
refreshIcons();

media.ontimeupdate = () => {
  updatePlayerState();
  // 拖动中歌词跟随滑块位置（oninput 已更新），timeupdate 不回写，
  // 否则高亮行在实际播放位置与拖动位置之间来回跳跃
  if (!progressDragging) lyrics.update(media.currentTime);
};

function togglePlay() {
  if (!media.src) return;
  if (media.paused) {
    media.play().catch(() => {});
  } else {
    media.pause();
  }
}

function toggleMute() {
  if (media.muted || media.volume === 0) {
    media.volume = lastVolume || 0.7;
    media.muted = false;
  } else {
    lastVolume = media.volume;
    media.muted = true;
  }
  updatePlayerState();
  showVolumeValue();
}

playToggle.onclick = togglePlay;

progress.oninput = () => {
  if (!Number.isFinite(media.duration)) return;
  // 拖动过程中只预览时间与歌词，不提交 seek，
  // 避免高频 seek 造成的抖动、连跳与卡死
  const seekTime = (Number(progress.value) / 100) * media.duration;
  progress.style.setProperty("--progress", `${Number(progress.value)}%`);
  currentTime.innerText = formatTime(seekTime);
  lyrics.update(seekTime);
};

// 松手时才提交一次真正的 seek
progress.onchange = () => {
  if (!Number.isFinite(media.duration)) return;
  media.currentTime = (Number(progress.value) / 100) * media.duration;
  // 歌曲在拖动期间自然播完：ended 被守卫拦下没有切歌，
  // 从松手位置恢复播放；若松手位置已在末尾会再次触发 ended 正常切歌
  if (endedWhileDragging) {
    endedWhileDragging = false;
    media.play().catch(() => {});
  }
};

function setPlaybackRate(rate) {
  playbackRate = rate;
  media.playbackRate = rate;
  playbackRateToggle.classList.toggle("is-active", rate !== 1);
  playbackRateOptions.forEach((option) => {
    const isSelected = Number(option.dataset.rate) === rate;
    option.classList.toggle("is-selected", isSelected);
    option.setAttribute("aria-checked", isSelected);
  });
}

function setRightArrowIndicatorVisible(visible) {
  playbackRateIndicator.classList.toggle("is-visible", visible);
  playbackRateIndicator.setAttribute("aria-hidden", String(!visible));
}

function setPlaybackRateMenuOpen(open) {
  playbackRateMenu.classList.toggle("is-visible", open);
  playbackRateToggle.setAttribute("aria-expanded", String(open));
}

// 菜单的 hover 显隐由 CSS(.speed-control:hover)处理，这里只同步 aria-expanded；
// 键盘操作（Enter/方向键）走 is-visible，与音量弹层同一套机制
const speedControl = playbackRateToggle.parentElement;
speedControl.addEventListener("mouseenter", () =>
  setPlaybackRateMenuOpen(true),
);
speedControl.addEventListener("mouseleave", () =>
  setPlaybackRateMenuOpen(false),
);

playbackRateOptions.forEach((option, index) => {
  option.onclick = () => {
    setPlaybackRate(Number(option.dataset.rate));
  };
  option.onkeydown = (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const offset = event.key === "ArrowDown" ? 1 : -1;
      playbackRateOptions[
        (index + offset + playbackRateOptions.length) %
          playbackRateOptions.length
      ].focus();
    }
    if (event.key === "Escape") {
      setPlaybackRateMenuOpen(false);
      playbackRateToggle.focus();
    }
  };
});

playbackRateToggle.onkeydown = (event) => {
  if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    event.stopPropagation();
    setPlaybackRateMenuOpen(true);
    if (event.key === "ArrowDown") playbackRateOptions[0].focus();
  }
  if (event.key === "Escape") setPlaybackRateMenuOpen(false);
};

// —— 声音增益档位（分贝补偿）：音量弹层里的响度辅助 ——
// 大小声差异大的音频用 +/-dB 档位拉齐。纯前端 Web Audio 实现，
// pywebview 与 Electron 双产线行为一致。
// 无持久化：档位只在本次会话内有效，每次启动回到 0dB（无状态运行）
const GAIN_MIN = -12;
const GAIN_MAX = 12;
let audioCtx = null;
let gainNode = null;
let currentGainDb = 0;

function clampGain(db) {
  if (!Number.isFinite(db)) return 0;
  return Math.min(Math.max(Math.round(db), GAIN_MIN), GAIN_MAX);
}

function updateGainUI() {
  gainInput.value = currentGainDb;
  // 轨道填充比例：-12dB 为 0%，+12dB 为 100%，与音量条同一套视觉
  gainInput.style.setProperty(
    "--gain",
    `${((currentGainDb - GAIN_MIN) / (GAIN_MAX - GAIN_MIN)) * 100}%`,
  );
  gainLabels.forEach((label) => {
    label.classList.toggle(
      "is-active",
      Number(label.dataset.gain) === currentGainDb,
    );
  });
}

// createMediaElementSource 对同一个元素只能调用一次，建图后音频固定走
// Web Audio，0dB 档也要保持 gain=1（断开会静音）。AudioContext 需要用户
// 手势才能 resume，所以建图/恢复都发生在点击档位或 play 事件里。
function applyGainGraph() {
  if (currentGainDb === 0) {
    if (gainNode) gainNode.gain.value = 1;
    return;
  }
  if (!audioCtx) {
    audioCtx = new AudioContext();
    const source = audioCtx.createMediaElementSource(media);
    gainNode = audioCtx.createGain();
    source.connect(gainNode);
    gainNode.connect(audioCtx.destination);
  }
  if (audioCtx.state === "suspended") audioCtx.resume();
  gainNode.gain.value = 10 ** (currentGainDb / 20);
}

media.addEventListener("play", () => {
  // 会话内选过非 0dB 档的，等首次播放（用户手势）再建图并恢复
  if (currentGainDb !== 0) applyGainGraph();
});

// 调增益时徽标显示增益值而不是音量百分比，短暂点亮后恢复音量显示
function showGainBadge() {
  volumeValue.innerText = `${currentGainDb > 0 ? "+" : ""}${currentGainDb}dB`;
  volumePopup.classList.add("is-visible");
  volumeValue.classList.add("is-visible");
  if (gainBadgeTimer) clearTimeout(gainBadgeTimer);
  gainBadgeTimer = setTimeout(() => {
    gainBadgeTimer = null;
    volumeValue.classList.remove("is-visible");
    volumePopup.classList.remove("is-visible");
    updatePlayerState();
  }, 900);
}

function setGain(db) {
  currentGainDb = clampGain(db);
  updateGainUI();
  applyGainGraph();
  showGainBadge();
}

gainInput.oninput = () => setGain(Number(gainInput.value));
// 增益不支持滚轮调节：整个弹层容器的滚轮统一走外层音量处理，只有拖动滑杆才改增益

updateGainUI();

muteToggle.onclick = toggleMute;

volume.oninput = () => {
  media.volume = Number(volume.value);
  if (media.volume > 0) lastVolume = media.volume;
  media.muted = media.volume === 0;
  updatePlayerState();
  showVolumeValue();
};

volumeControl.addEventListener(
  "wheel",
  (event) => {
    event.preventDefault();
    changeVolumeBy(event.deltaY < 0 ? VOLUME_STEP : -VOLUME_STEP);
  },
  { passive: false },
);

function showVolumeValue() {
  // 非悬停状态下（如键盘调音量）顺带把弹层点亮 1.2s
  volumePopup.classList.add("is-visible");
  volumeValue.classList.add("is-visible");
  clearTimeout(volumeBubbleTimer);
  volumeBubbleTimer = setTimeout(() => {
    volumePopup.classList.remove("is-visible");
    volumeValue.classList.remove("is-visible");
  }, 600);
}

// 弹层的 hover 显隐由 CSS(.volume-control:hover)处理，这里只负责非悬停时的短暂点亮

function seekBy(seconds) {
  if (!Number.isFinite(media.duration)) return;
  media.currentTime = Math.min(
    Math.max(media.currentTime + seconds, 0),
    media.duration,
  );
  updatePlayerState();
  lyrics.update(media.currentTime);
}

function cancelRightArrowHold() {
  if (rightArrowHoldTimer !== null) {
    clearTimeout(rightArrowHoldTimer);
    rightArrowHoldTimer = null;
  }
  if (rightArrowLongPress) {
    setPlaybackRate(playbackRateBeforeRightArrowHold);
    setRightArrowIndicatorVisible(false);
    rightArrowLongPress = false;
  }
}

function changeVolumeBy(delta) {
  const next = Math.min(Math.max(media.volume + delta, 0), 1);
  media.volume = next;
  if (next > 0) lastVolume = next;
  media.muted = next === 0;
  updatePlayerState();
  showVolumeValue();
}

document.addEventListener("keydown", (event) => {
  if (playbackRateMenu.classList.contains("is-visible")) return;
  if (
    event.target instanceof Element &&
    event.target.closest("#playback-rate-menu")
  )
    return;
  switch (event.key) {
    case "Tab":
      event.preventDefault();
      break;
    case " ":
      if (event.repeat) return;
      event.preventDefault();
      togglePlay();
      break;
    case "ArrowLeft":
      event.preventDefault();
      seekBy(-SEEK_STEP);
      break;
    case "ArrowRight":
      event.preventDefault();
      if (
        !event.repeat &&
        rightArrowHoldTimer === null &&
        !rightArrowLongPress
      ) {
        rightArrowHoldTimer = setTimeout(() => {
          rightArrowHoldTimer = null;
          rightArrowLongPress = true;
          playbackRateBeforeRightArrowHold = playbackRate;
          setPlaybackRate(2);
          setRightArrowIndicatorVisible(true);
        }, RIGHT_ARROW_HOLD_DELAY);
      }
      break;
    case "ArrowUp":
      event.preventDefault();
      changeVolumeBy(VOLUME_STEP);
      break;
    case "ArrowDown":
      event.preventDefault();
      changeVolumeBy(-VOLUME_STEP);
      break;
    case "m":
    case "M":
      if (event.repeat) return;
      toggleMute();
      break;
    case "f":
    case "F":
      // 与全屏按钮保持一致，仅视频模式下可用
      if (event.repeat || fullscreenToggle.disabled) return;
      event.preventDefault();
      toggleFullscreen();
      break;
  }
});

document.addEventListener("keyup", (event) => {
  if (event.key !== "ArrowRight") return;
  event.preventDefault();
  if (rightArrowHoldTimer !== null) {
    clearTimeout(rightArrowHoldTimer);
    rightArrowHoldTimer = null;
    seekBy(SEEK_STEP);
    return;
  }
  cancelRightArrowHold();
});

window.addEventListener("blur", cancelRightArrowHold);

media.onloadedmetadata = () => {
  setPlaybackRate(playbackRate);
  updatePlayerState();
};
media.onplay = updatePlayerState;
media.onpause = updatePlayerState;

// —— 音频设备变更自动暂停 ——
// 耳机断电/断连后系统会把声音切到默认设备（通常是外放），音量可能突然
// 变大惊扰人。pywebview 构建由原生 WASAPI 监控驱动（core/device_monitor.py：
// WebView2 的 file:// 页面拿不到设备授权，enumerateDevices 只返回匿名列表，
// JS 侧无法对比设备集合），这里只提供暂停入口；Electron 构建无原生监控，
// 用 devicechange 事件自行检测
window.__wolffiaPauseOnDeviceChange = () => {
  if (media.paused) return;
  media.pause();
};

if (window.electronWindow && navigator.mediaDevices) {
  let lastOutputIds = null;

  const snapshotOutputIds = async () => {
    const devices = await navigator.mediaDevices.enumerateDevices();
    // "default"/"communications" 是默认设备的别名，同一物理设备会重复出现，
    // 只统计真实设备 id；只看输出设备，插拔麦克风等输入设备不触发暂停
    return devices
      .filter(
        (device) =>
          device.kind === "audiooutput" &&
          device.deviceId !== "default" &&
          device.deviceId !== "communications",
      )
      .map((device) => device.deviceId)
      .sort()
      .join("|");
  };

  snapshotOutputIds().then((ids) => {
    lastOutputIds = ids;
  });

  navigator.mediaDevices.addEventListener("devicechange", async () => {
    if (media.paused) return;
    const devices = await navigator.mediaDevices.enumerateDevices();
    const outputs = devices.filter(
      (device) =>
        device.kind === "audiooutput" &&
        device.deviceId !== "default" &&
        device.deviceId !== "communications",
    );
    const ids = outputs
      .map((device) => device.deviceId)
      .sort()
      .join("|");
    // deviceId 被匿名（空字符串）时集合对比失效，事件本身就是信号
    const changed =
      outputs.some((device) => !device.deviceId) ||
      (lastOutputIds !== null && ids !== lastOutputIds);
    lastOutputIds = ids;
    if (changed) media.pause();
  });
}

window.addEventListener("resize", () => {
  // 拖宽列表后再缩小窗口时，把宽度收回可用范围内；
  // 收起状态下 rect 宽度为 0，回写会丢掉原宽度，跳过
  if (!listCollapsed) setListWidth(list.getBoundingClientRect().width);
  updateTitleMarquee();
  if (currentIdx >= 0) {
    const activeLine = wrapper.querySelector(".lrc-active");
    if (activeLine) {
      lyrics.recenterActive();
    }
  }
});

media.onended = () => {
  updatePlayerState();
  // 拖动期间不切歌，否则会一边拖一边连续跳歌。
  // 注意 seek 只在松手时提交，拖动中触发的 ended 一定是自然播完，
  // 记下来等松手后恢复播放，否则这次切歌会被永远丢弃
  if (progressDragging) {
    endedWhileDragging = true;
    return;
  }
  playNext();
};

// 加载/网络/解码错误不会触发 ended，循环与随机播放链就此中断；
// 出错后 currentTime 赋值也会失效（表现为拖进度条没反应），
// 只有换 src 才能恢复。这里自动跳下一首让播放继续，
// 连续多首失败（如服务器已停止）则由阈值兜底，避免无限切歌
media.onerror = () => {
  if (!media.error || !media.src) return;
  if (consecutiveErrors >= 3) return;
  consecutiveErrors += 1;
  playNext();
};

// 真正开始出声才算播放成功，清零连续出错计数
media.onplaying = () => {
  consecutiveErrors = 0;
};

updatePlayerState();
