const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const readline = require('node:readline/promises');
const { createHash } = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { createGunzip } = require('node:zlib');

const profile = process.env.USERPROFILE;
const portableNode = path.join(__dirname, 'runtime', 'node.exe');
const portable = fs.existsSync(portableNode);
const bin = path.join(__dirname, 'runtime');
const ffmpeg = portable ? path.join(bin, 'ffmpeg.exe') : path.join(process.env.APPDATA, 'npm', 'node_modules', 'yoinks', 'node_modules', 'ffmpeg-static', 'ffmpeg.exe');
const ytDlp = portable ? path.join(bin, 'yt-dlp.exe') : path.join(profile, '.yoinks', 'bin', 'yt-dlp.exe');

function versionParts(tag) {
  return /^v?(\d+)\.(\d+)\.(\d+)$/.exec(tag)?.slice(1).map(Number);
}

const config = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'release.json'), 'utf8')) || {}; }
  catch { return {}; }
})();
const brand = versionParts(config.version) ? 'ROOK v' + versionParts(config.version).join('.') : 'ROOK';

async function checkForUpdate() {
  try {
    if (!/^[\w-]+\/[\w.-]+$/.test(config.repository)) return;
    const current = versionParts(config.version);
    if (!current) return;
    const response = await fetch(`https://api.github.com/repos/${config.repository}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(3500),
    });
    if (!response.ok) return;
    const release = await response.json();
    const latest = versionParts(release.tag_name);
    if (!latest || release.draft || release.prerelease) return;
    const changeAt = latest.findIndex((part, index) => part !== current[index]);
    if (changeAt < 0 || latest[changeAt] <= current[changeAt]) return;

    const url = `https://github.com/${config.repository}/releases/tag/${release.tag_name}`;
    const state = path.join(process.env.LOCALAPPDATA || process.env.APPDATA, 'Rook');
    const marker = path.join(state, 'last-update.txt');
    const key = `${config.repository}@${release.tag_name}`;
    if (fs.existsSync(marker) && fs.readFileSync(marker, 'utf8').trim() === key) return;
    console.log(`Доступна версия ${latest.join('.')}. Открываю страницу релиза.\n${url}`);
    const browser = spawn(path.join(process.env.SystemRoot, 'explorer.exe'), [url], { detached: true, stdio: 'ignore' });
    browser.once('error', () => console.log(`Страница обновления: ${url}`));
    browser.once('spawn', () => {
      try {
        fs.mkdirSync(state, { recursive: true });
        fs.writeFileSync(marker, key, 'utf8');
      } catch {
        // The release link is still available if the notification cannot be remembered.
      }
    });
    browser.unref();
  } catch {
    // A missing release configuration or an unavailable GitHub must not block downloads.
  }
}

function saveFolder(override) {
  if (override) return path.resolve(override);
  const settings = path.join(__dirname, 'Папка сохранения.txt');
  if (!fs.existsSync(settings)) return path.join(profile, 'Downloads');
  const value = fs.readFileSync(settings, 'utf8').trim().replace(/^"(.*)"$/, '$1');
  if (!value || /[\r\n]/.test(value)) throw new Error('В файле «Папка сохранения.txt» укажите одну папку отдельной строкой.');
  const expanded = value.replace(/%([^%]+)%/g, (original, key) => process.env[key] || original);
  return path.resolve(__dirname, expanded);
}

async function fetchTool(target, url, sha256, compressed = false) {
  if (fs.existsSync(target)) return;
  console.log(`Первый запуск. Загружаю ${path.basename(target)}…`);
  const partial = `${target}.${process.pid}.part`;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(180_000) });
    if (!response.ok || !response.body) throw new Error(`Сервер загрузки вернул HTTP ${response.status}.`);
    const stages = [Readable.fromWeb(response.body)];
    if (compressed) stages.push(createGunzip());
    await pipeline(...stages, fs.createWriteStream(partial, { flags: 'wx' }));
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(partial)) hash.update(chunk);
    if (hash.digest('hex') !== sha256) throw new Error(`Контрольная сумма ${path.basename(target)} не совпала.`);
    if (!fs.existsSync(target)) fs.renameSync(partial, target);
  } finally {
    fs.rmSync(partial, { force: true });
  }
}

function run(program, args, capture = false) {
  const result = spawnSync(program, args, {
    encoding: 'utf8',
    windowsHide: true,
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'inherit', 'inherit'],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr?.trim() || `${path.basename(program)} завершился с кодом ${result.status}.`);
  return result;
}

function mediaInfo(file) {
  const { stderr } = run(ffmpeg, ['-hide_banner', '-nostdin', '-nostats', '-i', file,
    '-map', '0:v:0', '-map', '0:a:0?', '-t', '0', '-c', 'copy', '-f', 'null', 'NUL'], true);
  const input = stderr.split('Stream mapping:')[0];
  const duration = /Duration: (\d+):(\d+):([\d.]+)/.exec(input);
  return {
    video: input.match(/Stream #0:\d+[^\r\n]*?Video: ([^\r\n]+)/)?.[1],
    audio: input.match(/Stream #0:\d+[^\r\n]*?Audio: ([^\r\n]+)/)?.[1],
    duration: duration ? Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3]) : 0,
  };
}

async function runFfmpegProgress(args, onProgress, onDiagnostic) {
  const child = spawn(ffmpeg, ['-hide_banner', '-nostdin', '-nostats', '-progress', 'pipe:1', ...args], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', onDiagnostic ? 'pipe' : 'inherit'],
  });
  const completed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  const report = async () => {
    const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const progress = {};
    for await (const line of lines) {
      const equals = line.indexOf('=');
      if (equals < 0) continue;
      const key = line.slice(0, equals);
      progress[key] = line.slice(equals + 1);
      if (key === 'progress') onProgress(progress);
    }
  };
  const diagnostics = async () => {
    if (!onDiagnostic) return;
    const lines = readline.createInterface({ input: child.stderr, crlfDelay: Infinity });
    for await (const line of lines) onDiagnostic(line);
  };
  const [code] = await Promise.all([completed, report(), diagnostics()]);
  if (code !== 0) {
    const error = new Error(`ffmpeg.exe завершился с кодом ${code}.`);
    error.exitCode = code;
    throw error;
  }
}

async function checkedDuration(file, stream, label, expected) {
  console.log(`Проверяю ${label}…`);
  const terminal = process.stdout;
  const interactive = terminal.isTTY && process.env.TERM !== 'dumb';
  let seconds = 0;
  function draw(done = false) {
    const width = Math.min(42, Math.max(4, (terminal.columns || 80) - 30));
    const percent = done ? 100 : expected ? Math.min(99, 100 * seconds / expected) : undefined;
    const filled = percent === undefined ? 0 : Math.round(width * percent / 100);
    const bar = percent === undefined
      ? '─'.repeat(Math.floor(seconds) % width) + '━' + '─'.repeat(width - 1 - Math.floor(seconds) % width)
      : '━'.repeat(filled) + '─'.repeat(width - filled);
    const value = percent === undefined ? '' : ` ${percent.toFixed(1)}%`;
    terminal.write(`\r\x1b[2K[${bar}]${value} · ${elapsedTime(seconds * 1000)}`);
  }
  if (interactive) draw();
  try {
    await runFfmpegProgress(['-v', 'error', '-xerror', '-stats_period', '5', '-i', file,
      '-map', stream, '-c', 'copy', '-f', 'null', 'NUL'], progress => {
      const time = Number(progress.out_time_us);
      if (Number.isFinite(time)) seconds = Math.max(seconds, time / 1e6);
      if (interactive) draw();
    });
    if (!(seconds > 0)) throw new Error(`В файле отсутствуют читаемые данные дорожки ${stream}.`);
    if (interactive) draw(true);
    else console.log(`Проверка завершена · ${label}`);
  } finally {
    if (interactive) terminal.write('\n');
  }
  return seconds;
}

async function convertWithProgress(args, duration, offset = 0, final = true) {
  const terminal = process.stdout;
  const interactive = terminal.isTTY && process.env.TERM !== 'dumb';
  let seconds = offset;
  let speed = 0;
  let finishing = false;
  let lastPrinted = -Infinity;
  function draw(done = false, force = false) {
    const now = performance.now();
    if (!interactive && !force && now - lastPrinted < 30_000) return;
    lastPrinted = now;
    const width = Math.min(28, Math.max(4, (terminal.columns || 80) - 46));
    const percent = done ? 100 : Math.min(99.9, 100 * seconds / duration);
    const filled = Math.floor(width * percent / 100);
    const status = done ? 'Запись завершена'
      : finishing ? 'Завершаю запись…'
      : `Осталось ≈ ${speed > 0 && seconds > 0 ? elapsedTime(Math.ceil((duration - seconds) / speed) * 1000) : 'уточняется'}`;
    const line = `[${'━'.repeat(filled)}${'─'.repeat(width - filled)}] ${percent.toFixed(1)}% · ${status}`;
    if (interactive) terminal.write(`\r\x1b[2K${line}`);
    else console.log(line);
  }
  draw();
  try {
    await runFfmpegProgress(['-v', 'level+info', '-stats_period', '2', ...args], progress => {
      const time = Number(progress.out_time_us);
      if (Number.isFinite(time)) seconds = Math.min(duration, Math.max(seconds, offset + time / 1e6));
      speed = Number.parseFloat(progress.speed);
      if (final && (progress.progress === 'end' || seconds >= duration - 0.1)) finishing = true;
      draw();
    }, line => {
      if (line.includes('moving the moov atom')) {
        finishing = true;
        seconds = duration;
        draw(false, true);
      } else if (/\[(warning|error|fatal|panic)\]/i.test(line)) {
        if (interactive) terminal.write('\r\x1b[2K');
        console.error(line);
        if (interactive) draw();
      }
    });
    if (final) draw(true, true);
  } finally {
    if (interactive) terminal.write('\n');
  }
}

function checkLengths(video, audio, expected) {
  const duration = expected || Math.max(video, audio || 0);
  const tolerance = Math.min(5, Math.max(2, duration * 0.01));
  if (video < duration - tolerance || (audio && audio < duration - tolerance)) {
    throw new Error('Видеодорожка или звук обрываются раньше времени. Попробуйте скачать видео заново по исходной ссылке.');
  }
}

const cpuEncoder = { name: 'libx264', options: ['-preset', 'veryfast', '-crf', '18'], description: 'процессор' };
function h264Encoder(videoInfo) {
  const [dimensions = '128x72'] = videoInfo.match(/\b\d{2,5}x\d{2,5}\b/) || [];
  const evenSize = dimensions.split('x').map(value => Math.ceil(Number(value) / 2) * 2).join('x');
  const nvenc = ['-preset', 'p4', '-tune', 'hq', '-rc', 'vbr', '-cq', '21', '-b:v', '0'];
  const probe = spawnSync(ffmpeg, ['-hide_banner', '-nostdin', '-v', 'error', '-f', 'lavfi',
    '-i', `color=c=black:s=${evenSize}:r=60`, '-frames:v', '1', '-c:v', 'h264_nvenc', ...nvenc, '-f', 'null', 'NUL'], {
    windowsHide: true,
    stdio: 'ignore',
  });
  return probe.status === 0
    ? { name: 'h264_nvenc', options: nvenc, description: 'NVIDIA NVENC' }
    : cpuEncoder;
}

function estimatedTime(seconds) {
  if (!Number.isFinite(seconds)) return 'уточняется';
  const rounded = Math.max(0, Math.ceil(seconds));
  const minutes = Math.floor(rounded / 60);
  const remainder = rounded % 60;
  return minutes ? `${minutes} мин ${remainder} сек` : `${remainder} сек`;
}

function elapsedTime(milliseconds) {
  const total = Math.floor(milliseconds / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const seconds = total % 60;
  return [hours, minutes, seconds].map(value => String(value).padStart(2, '0')).join(':');
}

const castle = [
  "                    |>>>                        |>>>",
  "                    |                           |",
  "                _  _|_  _                   _  _|_  _",
  "               | |_| |_| |                 | |_| |_| |",
  "               \\  .      /                 \\ .    .  /",
  "                \\    ,  /                   \\    .  /",
  "                 | .   |_   _   _   _   _   _| ,   |",
  "                 |    .| |_| |_| |_| |_| |_| |  .  |",
  "                 | ,   | .    .     .      . |    .|",
  "                 |   . |  .     . .   .  ,   |.    |",
  "     ___----_____| .   |.   ,  _______   .   |   , |---~_____",
  "_---~            |     |  .   /+++++++\\    . | .   |         ~---_",
  "                 |.    | .    |+++++++| .    |   . |              ~-_",
  "              __ |   . |   ,  |+++++++|.  . _|__   |                 ~-_",
  "     ____--`~    '--~~__ .    |++++ __|----~    ~`---,              ___^~-__",
  "-~--~                   ~---__|,--~'                  ~~----_____-~'   `~----~",
];
const castleWidth = Math.max(...castle.map(line => line.length));

async function showDownload(args, signal, elapsed) {
  const terminal = process.stdout;
  const interactive = terminal.isTTY && process.env.TERM !== 'dumb';

  const marker = 'ROOK_PROGRESS ';
  const log = [];
  let title = 'Получаю данные о видео';
  let percent;
  let eta;

  function draw() {
    const width = Math.max(12, (terminal.columns || 80) - 1);
    const height = terminal.rows || 24;
    const barWidth = Math.min(42, width - 8);
    const filled = Math.round(barWidth * (percent ?? 0) / 100);
    const bar = `\x1b[96m${'━'.repeat(filled)}\x1b[90m${'─'.repeat(barWidth - filled)}\x1b[0m`;
    const center = (line, length = line.length) => ' '.repeat(Math.max(0, Math.floor((width - length) / 2))) + line;
    const progress = percent === undefined ? 'Ожидание данных…' : `${percent.toFixed(1)}%`;
    const timing = `Осталось примерно  ${estimatedTime(eta)}`;
    const showCastle = width >= castleWidth && height >= castle.length + 8;
    const art = showCastle ? `${castle.map(line => center(line, castleWidth)).join('\n')}\n` : '';
    const status = showCastle && height < castle.length + 10
      ? [center(`${progress}  ·  ${timing}`.slice(0, width))]
      : [center(progress.slice(0, width)), center(timing.slice(0, width))];
    const panel = [center(title.slice(0, width)), center(bar, barWidth), ...status,
      center('P — пауза · Ctrl+C — отмена'.slice(0, width))];
    const fixedRows = panel.length + (showCastle ? castle.length + 3 : 4);
    const logRows = Math.max(0, Math.min(9, height - fixedRows));
    const recent = [];
    for (const line of log.slice(-(logRows + 1))) {
      for (let offset = 0; offset < line.length; offset += width) recent.push(line.slice(offset, offset + width));
    }
    const space = '\n'.repeat(showCastle ? 1 : 1 + Math.max(0, Math.floor((height - fixedRows - logRows) / 2)));
    const timer = center(`Прошло  ${elapsedTime(elapsed())}`.slice(0, width));
    const heading = 'Сообщения загрузчика'.slice(0, width);
    const header = (showCastle ? [...panel, heading] : [...panel, '', heading]).join('\n');
    const messages = recent.slice(Math.max(0, recent.length - logRows)).map(line => {
      if (line.startsWith('WARNING:')) return `\x1b[33m${line}\x1b[0m`;
      if (line.startsWith('ERROR:')) return `\x1b[31m${line}\x1b[0m`;
      return line;
    });
    const banner = center(brand.slice(0, width));
    const screen = [`\x1b[1;96m${banner}\x1b[0m\n${art}${timer}${space}${header}`, ...messages].join('\n');
    terminal.write('\x1b[H\x1b[2J' + screen.split('\n').slice(0, height).join('\n'));
  }

  function update(rawLine) {
    if (rawLine.startsWith(marker)) {
      const progress = JSON.parse(rawLine.slice(marker.length));
      const total = progress.total_bytes || progress.total_bytes_estimate;
      percent = progress.status === 'finished' ? 100 : total ? Math.min(100, 100 * (progress.downloaded_bytes || 0) / total) : undefined;
      eta = progress.status === 'finished' ? 0 : progress.eta;
      title = 'Загрузка текущей дорожки';
    } else {
      const line = rawLine.replace(/[\x00-\x1f\x7f]/g, '').trimEnd();
      if (!line) return;
      log.push(line);
      if (!interactive) {
        terminal.write(`${line}\n`);
        return;
      }
      if (line.startsWith('[download] Destination:')) {
        title = 'Загрузка текущей дорожки';
        percent = undefined;
        eta = undefined;
      }
      if (line.startsWith('[Merger]')) {
        title = 'Объединяю видео и звук';
        percent = 100;
        eta = undefined;
      }
    }
    draw();
  }

  const progressArgs = interactive ? ['--progress', '--no-colors', '--progress-template', `download:${marker}%(progress)j`] : ['--progress', '--no-colors'];
  const child = spawn(ytDlp, [...progressArgs, ...args], {
    windowsHide: true,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const cancel = () => {
    if (process.platform === 'win32' && child.pid) {
      const taskkill = path.join(process.env.SystemRoot, 'System32', 'taskkill.exe');
      const stopped = spawnSync(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      if (stopped.status === 0) return;
    }
    child.kill();
  };
  signal.addEventListener('abort', cancel, { once: true });
  let ticker;
  if (interactive) {
    terminal.write('\x1b[?1049h\x1b[?25l');
    terminal.on('resize', draw);
    draw();
    ticker = setInterval(draw, 1000);
  }
  try {
    const completed = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    const streams = [child.stdout, child.stderr].map(async stream => {
      stream.setEncoding('utf8');
      const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
      for await (const line of lines) update(line);
    });
    const [code] = await Promise.all([completed, ...streams]);
    signal.throwIfAborted();
    if (code !== 0) {
      const lastError = log.findLastIndex(line => line.startsWith('ERROR:'));
      const diagnostic = log.slice(lastError < 0 ? -8 : lastError).join('\n');
      const error = new Error(`Загрузчик завершился с кодом ${code}.`);
      error.youtubeLoginRequired = /\[youtube\][^\n]*sign in to confirm (?:you.re|you are) not a bot/i.test(diagnostic);
      error.formatUnavailable = /requested format is not available/i.test(diagnostic);
      error.incompleteFormats = log.some(line => /failed to download m3u8 information.*(?:connection|timed? out|timeout|10054)/i.test(line));
      error.retryable = /bytes read[^\n]*more expected|IncompleteRead|Failed to resolve|getaddrinfo failed|timed? out|timeout|connection (?:reset|aborted|closed|refused)|remote end closed|HTTP Error (?:408|429|5\d\d)\b|unable to download video data[^\n]*HTTP Error 403/i.test(diagnostic);
      throw error;
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    if (interactive) {
      clearInterval(ticker);
      terminal.removeListener('resize', draw);
      terminal.write('\x1b[?25h\x1b[?1049l');
      if (log.length) terminal.write(`${log.join('\n')}\n`);
    }
  }
}

const resolutions = [0, 2160, 1440, 1080, 720, 480, 360, 240, 144];
const qualityName = value => value ? value + 'p' : 'Максимум';

async function chooseQuality(dir) {
  const file = path.join(dir, 'quality.txt');
  if (fs.readdirSync(dir).some(name => name.startsWith('source '))) {
    const saved = fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0;
    if (!resolutions.includes(saved)) throw new Error('Не удалось прочитать сохранённое качество.');
    console.log('Продолжаю загрузку · ' + qualityName(saved));
    return saved;
  }
  if (!process.stdin.isTTY) return 0;
  const menu = readline.createInterface({input: process.stdin, output: process.stdout});
  const stop = new AbortController();
  menu.on('SIGINT', () => stop.abort());
  try {
    console.log('\nКачество видео');
    console.log('  1  Максимум (Enter)     2  2160p (4K)     3  1440p (2K)');
    console.log('  4  1080p                5  720p           6  480p');
    console.log('  7  360p                 8  240p           9  144p');
    console.log('Если точного разрешения нет, выберу лучшее ниже него или минимум из доступных.');
    for (;;) {
      const answer = (await menu.question('Номер или разрешение (например, 720p): ', { signal: stop.signal })).trim().toLowerCase();
      const value = !answer ? 0 : /^[1-9]$/.test(answer) ? resolutions[Number(answer) - 1]
        : /^[24][kк]$/.test(answer) ? (answer[0] === '4' ? 2160 : 1440)
        : /^\d{3,4}[pр]?$/.test(answer) ? parseInt(answer, 10) : NaN;
      if (!resolutions.includes(value)) {
        console.log('Выберите пункт от 1 до 9 или нажмите Enter.');
        continue;
      }
      fs.writeFileSync(file, String(value));
      console.log('Выбрано · ' + qualityName(value));
      return value;
    }
  } catch (error) {
    if (!stop.signal.aborted) throw error;
    throw Object.assign(new Error('Выбор качества отменён.'), {code: 'DOWNLOAD_CANCELLED'});
  } finally { menu.close(); }
}

async function chooseFormat(dir) {
  const formats = ['mp4', 'mkv', 'mov'];
  const file = path.join(dir, 'format.txt');
  if (fs.existsSync(file) && fs.readdirSync(dir).some(name => /^(source |parts-v1-)/.test(name))) {
    const saved = fs.readFileSync(file, 'utf8').trim();
    if (formats.includes(saved)) {
      console.log('Сохранённый формат · ' + saved.toUpperCase());
      return saved;
    }
  }
  if (!process.stdin.isTTY) return 'mp4';
  const menu = readline.createInterface({input: process.stdin, output: process.stdout});
  const stop = new AbortController();
  menu.on('SIGINT', () => stop.abort());
  try {
    console.log('\nФормат готового видео · H.264 / AAC');
    console.log('  1  MP4 (Enter)     2  MKV     3  MOV');
    for (;;) {
      const answer = (await menu.question('Номер или формат: ', {signal: stop.signal})).trim().toLowerCase();
      const format = !answer ? 'mp4' : /^[1-3]$/.test(answer) ? formats[Number(answer)-1] : answer;
      if (!formats.includes(format)) {
        console.log('Введите 1, 2, 3 или название формата.');
        continue;
      }
      fs.writeFileSync(file, format);
      console.log('Выбрано · ' + format.toUpperCase());
      return format;
    }
  } catch (error) {
    if (!stop.signal.aborted) throw error;
    throw Object.assign(new Error('Выбор формата отменён.'), {code: 'DOWNLOAD_CANCELLED'});
  } finally { menu.close(); }
}

async function download(url, dir, quality) {
  const meta = path.join(dir, 'metadata.txt');
  if (fs.existsSync(meta)) {
    try {
      const cached = readDownloadMetadata(meta, dir);
      if (path.basename(cached.file).startsWith('source [') && fs.statSync(cached.file).size > 0) {
        mediaInfo(cached.file);
        console.log('Готовая загрузка найдена на диске. Перехожу к проверке.');
        return cached;
      }
    } catch (error) {
      console.log(`Не удалось открыть сохранённую загрузку: ${error.message}`);
    }
  }
  const host = new URL(url).hostname.toLowerCase();
  const isYouTube = host === 'youtu.be' || host === 'youtube.com' || host.endsWith('.youtube.com');
  const cachedFiles = isYouTube ? fs.readdirSync(dir) : [];
  const video = cachedFiles.map(file => /^source \[([^\]]+)\]\.f([\w-]+)\.(?:webm|mp4)\.part$/i.exec(file)).find(Boolean);
  const audio = cachedFiles.map(file => /^source \[([^\]]+)\]\.f([\w-]+)\.(?:m4a|opus|aac)$/i.exec(file)).find(match => match && match[1] === video?.[1]);
  const retainedFormats = video && audio ? `${video[2]}+${audio[2]}` : undefined;
  let browser;
  let recheckedFormats = false;
  let elapsedMs = 0;
  const args = ['--ignore-config', '--no-playlist', '--no-simulate', '--abort-on-unavailable-fragments',
    '--continue', '--part', '--http-chunk-size', '2M', '--socket-timeout', '25',
    '--retries', 'infinite', '--fragment-retries', 'infinite',
    '--js-runtimes', `node:${process.execPath}`, '--ffmpeg-location', ffmpeg,
    '-f', 'bv*+ba/b', '--format-sort-force',
    '-S', (quality ? 'res:' + quality : 'res') + ',fps,hdr:SDR,+vcodec:avc,lang,+acodec:m4a', '--merge-output-format', 'mkv',
    '--windows-filenames', '--newline', '--progress-delta', '0.5',
    '-P', `home:${dir}`, '-o', 'source [%(id)s].%(ext)s',
    '--print-to-file', 'after_move:%(filepath)j\n%(duration)j\n%(title)j\n%(id)j', meta, '--', url];
  const cancelled = new Error('Загрузка отменена.');
  cancelled.code = 'DOWNLOAD_CANCELLED';
  const pausedError = new Error('Загрузка приостановлена.');
  let activeAttempt;
  let isCancelled = false;
  let isPaused = false;
  let wake;
  let pickBrowser;
  let allowSameSession;
  const cancel = () => {
    if (isCancelled) return;
    isCancelled = true;
    activeAttempt?.abort(cancelled);
    wake?.();
    pickBrowser?.(null);
  };
  const input = process.stdin;
  const previousRawMode = input.isRaw;
  const onKey = keys => {
    const text = keys.toString('utf8');
    if (text.includes('\x03')) {
      cancel();
    } else if (pickBrowser) {
      const browsers = { '1': 'firefox', '2': 'chrome', '3': 'edge' };
      const key = text.trim();
      if (Object.hasOwn(browsers, key)) pickBrowser(browsers[key]);
      else if (allowSameSession && /^[rRкК]$/.test(key)) pickBrowser('retry');
      else if (key === '0') pickBrowser(null);
    } else if (!isCancelled && /^[pPзЗ]$/.test(text)) {
      isPaused = !isPaused;
      if (isPaused) activeAttempt?.abort(pausedError);
      else wake?.();
    }
  };
  async function selectBrowser(message, allowRetry = false) {
    console.log(message);
    console.log(`1 — Firefox · 2 — Chrome · 3 — Edge${allowRetry ? ' · R — повторить в той же сессии' : ''} · 0 — отмена.`);
    allowSameSession = allowRetry;
    const choice = await new Promise(resolve => { pickBrowser = resolve; });
    pickBrowser = undefined;
    allowSameSession = false;
    if (!choice) throw cancelled;
    if (choice !== 'retry') {
      browser = choice;
      console.log(`Пробую продолжить загрузку через ${browser}.`);
    }
  }
  process.on('SIGINT', cancel);
  try {
    if (input.isTTY) {
      input.setRawMode(true);
      input.on('data', onKey);
      input.resume();
      console.log('P — пауза. Ctrl+C — отменить загрузку.');
    }
    let retries = 0;
    for (;;) {
      if (isCancelled) throw cancelled;
      if (isPaused) {
        console.log('Загрузка на паузе. P — продолжить. Ctrl+C — отменить.');
        await new Promise(resolve => { wake = resolve; });
        wake = undefined;
        if (isCancelled) throw cancelled;
        console.log('Продолжаю загрузку с сохранённого места.');
      }
      activeAttempt = new AbortController();
      fs.rmSync(meta, { force: true });
      try {
        const command = browser ? ['--cookies-from-browser', browser, ...args] : [...args];
        if (retainedFormats) command[command.indexOf('-f') + 1] = retainedFormats;
        const startedAt = performance.now();
        await showDownload(command, activeAttempt.signal, () => elapsedMs + performance.now() - startedAt)
          .finally(() => { elapsedMs += performance.now() - startedAt; });
        break;
      } catch (error) {
        if (isCancelled) throw cancelled;
        if (error === pausedError) continue;
        if (retainedFormats && error.formatUnavailable) {
          if (error.incompleteFormats && !recheckedFormats) {
            recheckedFormats = true;
            console.log('Запрос форматов оборвался. Проверяю сохранённые форматы ещё раз.');
            continue;
          }
          if (!input.isTTY) throw new Error(`В этой сессии YouTube не отдал сохранённые форматы ${retainedFormats}.`);
          await selectBrowser(`В этой сессии YouTube не отдал сохранённые форматы ${retainedFormats}. Можно проверить их в другой сессии.`, true);
          recheckedFormats = false;
          continue;
        }
        if (error.youtubeLoginRequired && isYouTube) {
          if (!input.isTTY) throw new Error('Для входа через браузер откройте скачиватель в обычном окне терминала.');
          await selectBrowser(browser
            ? 'YouTube не принял сессию. Проверьте вход в браузере или выберите другой.'
            : 'YouTube просит войти. Войдите в YouTube в обычном окне браузера и выберите браузер с этой сессией.', Boolean(browser));
          recheckedFormats = false;
          continue;
        }
        if (!error.retryable) throw error;
        retries++;
        console.log(`Сбой сети. Продолжаю загрузку. Автоматический повтор №${retries}.`);
      } finally {
        activeAttempt = undefined;
      }
    }
  } finally {
    process.removeListener('SIGINT', cancel);
    if (input.isTTY) {
      input.removeListener('data', onKey);
      input.pause();
      try { input.setRawMode(Boolean(previousRawMode)); }
      catch (error) { if (error.code !== 'EPERM') throw error; }
    }
  }
  return { ...readDownloadMetadata(meta, dir), elapsedMs };
}

function readDownloadMetadata(meta, dir) {
  const [fileJson, durationJson, titleJson, idJson] = fs.readFileSync(meta, 'utf8').trim().split(/\r?\n/);
  const file = JSON.parse(fileJson);
  const duration = durationJson === 'NA' ? 0 : JSON.parse(durationJson);
  if (path.dirname(path.resolve(file)).toLowerCase() !== path.resolve(dir).toLowerCase()) {
    throw new Error('Временный файл оказался вне папки загрузки.');
  }
  const name = `${JSON.parse(titleJson).slice(0, 100)} [${JSON.parse(idJson)}]`.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
  return { file, duration: Number(duration) || 0, name };
}

async function prepare(source, folder, staging) {
  const isUrl = /^https?:\/\//i.test(source);
  const quality = isUrl ? await chooseQuality(staging) : 0;
  const format = await chooseFormat(staging);
  const input = isUrl ? await download(source, staging, quality) : { file: path.resolve(source), duration: 0 };
  const info = mediaInfo(input.file);

  const stat = fs.statSync(input.file);
  const identity = createHash('sha256').update(JSON.stringify([input.file, stat.size, stat.mtimeMs, stat.birthtimeMs, stat.ino])).digest('hex').slice(0,24);
  const parts = path.join(staging, 'parts-v1-' + identity);
  fs.mkdirSync(parts, {recursive:true});
  const audit = path.join(parts, 'checked.json');
  let video, audio;
  try { ({ video, audio } = JSON.parse(fs.readFileSync(audit, 'utf8'))); } catch {}
  if (!(Number.isFinite(video) && video > 0 && Number.isFinite(audio) && (info.audio ? audio > 0 : audio === 0))) {
    video = await checkedDuration(input.file, '0:v:0', 'видео в исходнике', input.duration || info.duration);
    audio = info.audio ? await checkedDuration(input.file, '0:a:0', 'звук в исходнике', input.duration || video) : 0;
    checkLengths(video, audio, input.duration);
    fs.writeFileSync(audit, JSON.stringify({video,audio}));
  } else console.log('Исходник не изменился. Использую сохранённую проверку.');
  if (isUrl && !audio) throw new Error('В загрузке отсутствует звуковая дорожка.');
  checkLengths(video, audio, input.duration);

  const h264 = /^h264\b/.test(info.video || '') && /\byuv420p\b/.test(info.video);
  const aac = /^aac \(LC\)/.test(info.audio || '');
  const encoder = h264 ? null : h264Encoder(info.video || '');
  const stagedFile = path.join(staging, 'Rook-ready.' + format);
  // An interruption after linking the final output must never overwrite that output.
  if (fs.existsSync(stagedFile) && fs.statSync(stagedFile).nlink > 1) fs.unlinkSync(stagedFile);
  const expected = Math.max(video, audio);

  const audioOptions = audio ? ['-c:a', aac ? 'copy' : 'aac', ...(aac ? [] : ['-b:a', '256k'])] : [];
  const outputOptions = [...audioOptions, ...(format === 'mkv' ? [] : ['-movflags', '+faststart']), stagedFile];
  if (!encoder) {
    console.log('Подготавливаю ' + format.toUpperCase() + '…');
    await convertWithProgress(['-y', '-xerror', '-i', input.file, '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'copy', ...outputOptions], expected);
  } else {
    const interval = 300;
    const count = Math.max(1, Math.ceil(video / interval));
    const previous = path.join(staging, 'retry-cpu.flag');
    let codec = fs.existsSync(previous) ? cpuEncoder : encoder;
    const list = [];
    let resumed = false;
    for (let i = 0; i < count; i++) {
      const start = i * interval;
      const last = i === count - 1;
      const length = Math.min(interval, video - start);
      const name = 'video-' + i + '.mp4';
      const file = path.join(parts, name);
      const temp = path.join(parts, 'writing-' + process.pid + '.mp4');
      list.push('file ' + name);
      if (!last) list.push('duration ' + interval);
      const valid = candidate => {
        try {
          const meta = mediaInfo(candidate);
          return /^h264\b/.test(meta.video) && meta.duration > 0 && Math.abs(meta.duration - length) < 1;
        } catch { return false; }
      };
      if (fs.existsSync(file) && valid(file)) { resumed = true; continue; }
      if (resumed) console.log('Продолжаю с ' + elapsedTime(start * 1000));
      resumed = false;
      const encode = async () => {
        console.log('Фрагмент ' + (i+1) + '/' + count + ' · ' + codec.description);
        await convertWithProgress(['-y','-xerror', ...(fs.existsSync(previous) ? ['-threads','1'] : []),
          '-ss', String(start), '-i', input.file, ...(last ? [] : ['-t',String(interval)]),
          '-map','0:v:0','-c:v', codec.name, ...codec.options, '-vf','pad=ceil(iw/2)*2:ceil(ih/2)*2',
          '-pix_fmt','yuv420p','-fps_mode','passthrough','-video_track_timescale','90000',temp], video, start, false);
        if (!valid(temp)) throw new Error('Фрагмент не прошёл проверку длительности. Готовые части сохранены.');
        fs.renameSync(temp,file);
      };
      try { await encode(); } catch (error) {
        if (codec.name !== 'h264_nvenc' || (error.exitCode >>> 0) !== 0xc0000005) throw error;
        fs.writeFileSync(previous,'0xc0000005');
        codec = cpuEncoder;
        console.warn('Сбой FFmpeg. Повторяю текущий фрагмент на процессоре.');
        await encode();
      }
    }
    const manifest = path.join(parts,'video.ffconcat');
    fs.writeFileSync(manifest, list.join('\n') + '\n');
    console.log('Собираю готовые фрагменты в ' + format.toUpperCase() + '…');
    await convertWithProgress(['-y','-xerror','-f','concat','-safe','1','-i',manifest,
      ...(audio ? ['-i',input.file] : []),'-map','0:v:0', ...(audio ? ['-map','1:a:0'] : []),
      '-c:v','copy', ...outputOptions],expected);
  }

  const output = mediaInfo(stagedFile);
  if (!/^h264\b/.test(output.video || '') || (audio && !/^aac \(LC\)/.test(output.audio || ''))) {
    throw new Error('Готовый файл не прошёл проверку кодеков.');
  }
  const outputVideo = await checkedDuration(stagedFile, '0:v:0', 'видео в новом файле', expected);
  const outputAudio = audio ? await checkedDuration(stagedFile, '0:a:0', 'звук в новом файле', expected) : 0;
  checkLengths(outputVideo, outputAudio, expected);
  const base = `${(input.name || path.parse(input.file).name).slice(0, 130).trim()}`;
  for (let index = 1; ; index++) {
    const target = path.join(folder, `${base}${index === 1 ? '' : ` (${index})`}.${format}`);
    try {
      try { fs.linkSync(stagedFile, target); }
      catch (err) {
        if (err.code === 'EEXIST') throw err;
        fs.copyFileSync(stagedFile, target, fs.constants.COPYFILE_EXCL);
      }
      return { file: target, elapsedMs: input.elapsedMs };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
}

function acquireDownloadLock(staging) {
  const lock = `${staging}.lock`;
  let descriptor;
  try {
    descriptor = fs.openSync(lock, 'wx');
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const owner = Number(fs.readFileSync(lock, 'utf8'));
    if (!Number.isSafeInteger(owner) || owner <= 0) throw new Error('Эта ссылка уже обрабатывается в другом окне.');
    try {
      process.kill(owner, 0);
    } catch (processError) {
      if (processError.code === 'ESRCH' && Number(fs.readFileSync(lock, 'utf8')) === owner) {
        fs.unlinkSync(lock);
        descriptor = fs.openSync(lock, 'wx');
      }
    }
    if (descriptor === undefined) throw new Error('Эта ссылка уже обрабатывается в другом окне.');
  }
  try {
    fs.writeFileSync(descriptor, String(process.pid));
  } finally {
    fs.closeSync(descriptor);
  }
  return () => fs.rmSync(lock, { force: true });
}

async function processSource(source, outputFolder) {
  const folder = saveFolder(outputFolder);
  if (portable) {
    await fetchTool(ffmpeg, 'https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1/ffmpeg-win32-x64.gz', '04e1307997530f9cf2fe35cba2ca7e8875ca91da02f89d6c7243df819c94ad00', true);
    if (/^https?:\/\//i.test(source)) {
      await fetchTool(ytDlp, 'https://github.com/yt-dlp/yt-dlp/releases/download/2026.11.23/yt-dlp.exe', '622ed48023cac1daa52a3bf3a6ac38f03514de214b5f0fa069389fd0f6d17e5c');
    }
  }
  fs.mkdirSync(folder, { recursive: true });
  const isUrl = /^https?:\/\//i.test(source);
  const key = createHash('sha256').update(isUrl ? source : path.resolve(source)).digest('hex').slice(0, 24);
  // Preserve partial downloads from v1.0.0 and v1.0.1.
  const legacy = isUrl && path.join(folder, `.premiere-video-resume-${key}`);
  const staging = isUrl
    ? (fs.existsSync(legacy) ? legacy : path.join(folder, `.rook-resume-${key}`))
    : path.join(folder, '.rook-local-' + key);
  const release = acquireDownloadLock(staging);
  let complete = false;
  try {
    fs.mkdirSync(staging, { recursive: true });
    const result = await prepare(source, folder, staging);
    console.log(`\nГотовый файл:\n${result.file}`);
    if (result.elapsedMs !== undefined) console.log(`Время скачивания  ${elapsedTime(result.elapsedMs)}`);
    complete = true;
  } catch (error) {
    if (fs.existsSync(staging) && fs.readdirSync(staging).some(name => name.startsWith('parts-v1-'))) {
      console.error('Готовые фрагменты сохранены. Для продолжения укажите ту же ссылку или путь.');
    } else if (isUrl && fs.existsSync(staging) && fs.readdirSync(staging).some(name => name.startsWith('source '))) {
      console.error(error.code === 'DOWNLOAD_CANCELLED'
        ? 'Полученные данные сохранены.'
        : 'Полученные данные сохранены. Повторите ту же ссылку, чтобы продолжить загрузку.');
    }
    throw error;
  } finally {
    try {
      if (complete) fs.rmSync(staging, { recursive: true, force: true });
    } finally {
      release();
    }
  }
}

async function main() {
  const [arg, outputFolder] = process.argv.slice(2);
  if (!arg) {
    console.log(brand);
    await checkForUpdate();
  }
  for (;;) {
    let value = arg;
    if (!value) {
      const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
      // Repeated Ctrl+C after cancellation must stay inside the prompt, not reach cmd.exe.
      prompt.on('SIGINT', () => {
        if (prompt.line) {
          prompt.write(null, {ctrl: true, name: 'e'});
          prompt.write(null, {ctrl: true, name: 'u'});
        }
      });
      try {
        value = await prompt.question('Вставьте ссылку или путь к видео и нажмите Enter: ');
      } finally {
        prompt.close();
      }
    }
    const source = value.trim().replace(/^"(.*)"$/, '$1');
    if (!source) return;
    try {
      await processSource(source, outputFolder);
      return;
    } catch (error) {
      if (error.code !== 'DOWNLOAD_CANCELLED') throw error;
      console.log(error.message);
      if (arg || !process.stdin.isTTY) return;
    }
  }
}

main().catch(error => {
  console.error(`\nОшибка: ${error.message}`);
  process.exitCode = 1;
});
