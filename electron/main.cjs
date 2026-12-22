'use strict';

const { app, BrowserWindow, Menu, dialog, ipcMain } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_PROGRAMS_DIR = 'C:\\Users\\metalworks\\Desktop\\Programy_Plazma';
const SHEET_DB_PATH = 'C:\\Program Files (x86)\\IBE-Software\\cncCUT\\SheetDB\\SheetDB.txt';
const SUPPORTED_EXTENSIONS = new Set(['.ncp', '.dxf', '.nc', '.cnc']);

let mainWindow = null;
let lastDialogDir = null;

function toCrlf(content) {
  return String(content ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n/g, '\r\n');
}

function readFilePayload(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return null;
  const resolved = path.resolve(filePath);
  try {
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) return null;
    const content = fs.readFileSync(resolved, 'utf8');
    rememberDialogDir(resolved);
    return {
      filePath: resolved,
      filename: path.basename(resolved),
      ext: path.extname(resolved).toLowerCase(),
      content
    };
  } catch {
    return null;
  }
}

function extractCliFilePath(argv) {
  const startIdx = app.isPackaged ? 1 : 2;
  for (let i = startIdx; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg || arg.startsWith('-')) continue;
    const ext = path.extname(arg).toLowerCase();
    if (!SUPPORTED_EXTENSIONS.has(ext)) continue;
    try {
      const resolved = path.resolve(arg);
      if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
        return resolved;
      }
    } catch {
      // Ignore inaccessible CLI argument
    }
  }
  return null;
}

function rememberDialogDir(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return;
  try {
    const dir = path.dirname(path.resolve(filePath));
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
      lastDialogDir = dir;
      const settings = loadSettingsFromDisk();
      if (settings.lastOpenedDir !== dir) {
        settings.lastOpenedDir = dir;
        saveSettingsToDisk(settings);
      }
    }
  } catch {
    // Non-fatal
  }
}

function getDefaultDialogDir() {
  try {
    if (lastDialogDir && fs.existsSync(lastDialogDir) && fs.statSync(lastDialogDir).isDirectory()) {
      return lastDialogDir;
    }
    const settings = loadSettingsFromDisk();
    const lastDir = settings?.lastOpenedDir;
    if (typeof lastDir === 'string' && lastDir.trim() && fs.existsSync(lastDir) && fs.statSync(lastDir).isDirectory()) {
      lastDialogDir = lastDir;
      return lastDir;
    }
  } catch {
    // Ignore settings read errors
  }
  try {
    if (fs.existsSync(DEFAULT_PROGRAMS_DIR) && fs.statSync(DEFAULT_PROGRAMS_DIR).isDirectory()) {
      return DEFAULT_PROGRAMS_DIR;
    }
  } catch {
    // Ignore missing default dir
  }
  return app.getPath('documents');
}

function parseSheetDb(sheetDbPath) {
  try {
    if (!fs.existsSync(sheetDbPath)) return [];
    const raw = fs.readFileSync(sheetDbPath, 'utf8');
    const lines = raw.split(/\r?\n/);
    const map = new Map();
    let count = 0;

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('[')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim();
      if (key === 'Count') {
        const parsed = Number.parseInt(val, 10);
        if (Number.isFinite(parsed) && parsed > 0) count = parsed;
      } else {
        map.set(key, val);
      }
    }

    const presets = [];
    for (let i = 0; i < count; i++) {
      const material = map.get(`Material_${i}`) || 'ST37';
      const thickness = Number.parseFloat(map.get(`Thickness_${i}`) || '2.0') || 2.0;
      const width = Number.parseFloat(map.get(`Width_${i}`) || '3000') || 3000;
      const height = Number.parseFloat(map.get(`Height_${i}`) || '1500') || 1500;
      const speed = Number.parseFloat(map.get(`Speed_${i}`) || '1800') || 1800;
      const cutOffset = Number.parseFloat(map.get(`CutOffset_${i}`) || '0') || 0;
      const cuttingParm = map.get(`CuttingParm_${i}`) || 'U';
      presets.push({
        name: `${width}×${height} ${material} ${thickness}mm`,
        material,
        thickness,
        width,
        height,
        cutSpeed: speed,
        cutOffset,
        cuttingParm
      });
    }
    return presets;
  } catch {
    return [];
  }
}

function getSettingsPath() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function buildInitialSettings() {
  const sheetPresets = parseSheetDb(SHEET_DB_PATH);
  const first = sheetPresets[0];
  return {
    defaultSheet: {
      width: first ? first.width : 3000,
      height: first ? first.height : 1500,
      thickness: first ? first.thickness : 2.0,
      material: first ? first.material : 'ST37',
      margin: 10,
      partSpacing: 8,
      kerfWidth: 1.5,
      cutSpeed: first ? first.cutSpeed : 1800,
      rapidSpeed: 12000,
      pierceTimeSec: 0.6
    },
    sheetPresets,
    recentFiles: []
  };
}

function loadSettingsFromDisk() {
  const settingsPath = getSettingsPath();
  if (!fs.existsSync(settingsPath)) {
    const initial = buildInitialSettings();
    try {
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      fs.writeFileSync(settingsPath, JSON.stringify(initial, null, 2), 'utf8');
    } catch {
      // Non-fatal if userData is temporarily read-only
    }
    return initial;
  }
  try {
    const raw = fs.readFileSync(settingsPath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return buildInitialSettings();
  }
}

function saveSettingsToDisk(settings) {
  const settingsPath = getSettingsPath();
  try {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify(settings ?? {}, null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
}

async function saveWithDialog(defaultName, content) {
  const baseDir = getDefaultDialogDir();
  let defaultPath;
  if (typeof defaultName === 'string' && defaultName.trim()) {
    const clean = defaultName.trim();
    defaultPath = path.isAbsolute(clean) ? clean : path.join(baseDir, clean);
  } else {
    defaultPath = path.join(baseDir, 'program.ncp');
  }
  if (!path.extname(defaultPath)) {
    defaultPath += '.ncp';
  }

  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Zapisz program CNC jako',
    defaultPath,
    filters: [
      { name: 'Program Eckert DIN (*.ncp)', extensions: ['ncp'] },
      { name: 'Program CNC (*.nc, *.cnc)', extensions: ['nc', 'cnc'] },
      { name: 'Wszystkie pliki', extensions: ['*'] }
    ]
  });

  if (result.canceled || !result.filePath) {
    return null;
  }

  fs.writeFileSync(result.filePath, toCrlf(content), 'utf8');
  rememberDialogDir(result.filePath);
  return {
    filePath: result.filePath,
    filename: path.basename(result.filePath)
  };
}

function sendMenuAction(action, payload) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (payload !== undefined) {
    mainWindow.webContents.send('menu-action', action, payload);
  } else {
    mainWindow.webContents.send('menu-action', action);
  }
}

function buildApplicationMenu() {
  const template = [
    {
      label: 'Plik',
      submenu: [
        {
          label: 'Otwórz...',
          accelerator: 'CmdOrCtrl+O',
          click: () => sendMenuAction('open')
        },
        {
          label: 'Dodaj detale na arkusz...',
          accelerator: 'CmdOrCtrl+Shift+O',
          click: () => sendMenuAction('add-parts')
        },
        {
          label: 'Zapisz',
          accelerator: 'CmdOrCtrl+S',
          click: () => sendMenuAction('save')
        },
        {
          label: 'Zapisz jako...',
          accelerator: 'CmdOrCtrl+Shift+S',
          click: () => sendMenuAction('save-as')
        },
        { type: 'separator' },
        {
          label: 'Zakończ',
          accelerator: 'Alt+F4',
          role: 'quit'
        }
      ]
    },
    {
      label: 'Edycja',
      submenu: [
        {
          label: 'Cofnij',
          accelerator: 'CmdOrCtrl+Z',
          click: () => sendMenuAction('undo')
        },
        {
          label: 'Ponów',
          accelerator: 'CmdOrCtrl+Y',
          click: () => sendMenuAction('redo')
        }
      ]
    },
    {
      label: 'Widok',
      submenu: [
        {
          id: 'view-grid',
          label: 'Siatka',
          type: 'checkbox',
          checked: true,
          click: (item) => sendMenuAction('toggle-view-layer', { key: 'showGrid', checked: item.checked })
        },
        {
          id: 'view-leads',
          label: 'Wpalenia',
          type: 'checkbox',
          checked: true,
          click: (item) => sendMenuAction('toggle-view-layer', { key: 'showLeads', checked: item.checked })
        },
        {
          id: 'view-order',
          label: 'Kolejność',
          type: 'checkbox',
          checked: true,
          click: (item) => sendMenuAction('toggle-view-layer', { key: 'showOrder', checked: item.checked })
        },
        {
          id: 'view-dims',
          label: 'Wymiary',
          type: 'checkbox',
          checked: true,
          click: (item) => sendMenuAction('toggle-view-layer', { key: 'showDimensions', checked: item.checked })
        },
        {
          id: 'view-rapids',
          label: 'Przejazdy G0',
          type: 'checkbox',
          checked: true,
          click: (item) => sendMenuAction('toggle-view-layer', { key: 'showRapids', checked: item.checked })
        },
        { type: 'separator' },
        {
          label: 'Pokaż wszystkie warstwy',
          click: () => {
            const appMenu = Menu.getApplicationMenu();
            for (const id of ['view-grid', 'view-leads', 'view-order', 'view-dims', 'view-rapids']) {
              const mi = appMenu?.getMenuItemById(id);
              if (mi) mi.checked = true;
            }
            sendMenuAction('set-all-view-layers', true);
          }
        },
        {
          label: 'Tylko kontury',
          click: () => {
            const appMenu = Menu.getApplicationMenu();
            for (const id of ['view-grid', 'view-leads', 'view-order', 'view-dims', 'view-rapids']) {
              const mi = appMenu?.getMenuItemById(id);
              if (mi) mi.checked = false;
            }
            sendMenuAction('set-all-view-layers', false);
          }
        },
        { type: 'separator' },
        {
          label: 'Dopasuj widok',
          accelerator: 'CmdOrCtrl+0',
          click: () => sendMenuAction('fit-view')
        },
        { type: 'separator' },
        {
          label: 'Narzędzia deweloperskie',
          accelerator: 'F12',
          click: () => {
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.toggleDevTools();
            }
          }
        }
      ]
    },
    {
      label: 'Narzędzia',
      submenu: [
        {
          label: 'Optymalizuj kolejność',
          click: () => sendMenuAction('optimize-order')
        },
        {
          label: 'Wspólna linia',
          click: () => sendMenuAction('common-line')
        }
      ]
    },
    {
      label: 'Pomoc',
      submenu: [
        {
          label: 'O programie',
          click: () => sendMenuAction('about')
        }
      ]
    }
  ];

  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
}

function registerIpcHandlers() {
  ipcMain.handle('dialog:openFile', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Otwórz program CNC lub rysunek DXF',
      defaultPath: getDefaultDialogDir(),
      properties: ['openFile'],
      filters: [
        { name: 'Programy CNC i DXF (*.ncp, *.dxf, *.nc, *.cnc)', extensions: ['ncp', 'dxf', 'nc', 'cnc'] },
        { name: 'Programy Eckert (*.ncp, *.nc, *.cnc)', extensions: ['ncp', 'nc', 'cnc'] },
        { name: 'Rysunki DXF (*.dxf)', extensions: ['dxf'] },
        { name: 'Wszystkie pliki', extensions: ['*'] }
      ]
    });

    if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
      return null;
    }
    rememberDialogDir(result.filePaths[0]);
    return readFilePayload(result.filePaths[0]);
  });

  ipcMain.handle('dialog:openFiles', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Dodaj detale CNC lub rysunki DXF na arkusz',
      defaultPath: getDefaultDialogDir(),
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: 'Programy CNC i DXF (*.ncp, *.dxf, *.nc, *.cnc)', extensions: ['ncp', 'dxf', 'nc', 'cnc'] },
        { name: 'Programy Eckert (*.ncp, *.nc, *.cnc)', extensions: ['ncp', 'nc', 'cnc'] },
        { name: 'Rysunki DXF (*.dxf)', extensions: ['dxf'] },
        { name: 'Wszystkie pliki', extensions: ['*'] }
      ]
    });

    if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
      return [];
    }
    rememberDialogDir(result.filePaths[0]);
    return result.filePaths.map((fp) => readFilePayload(fp)).filter(Boolean);
  });

  ipcMain.handle('file:read', async (_event, filePath) => {
    return readFilePayload(filePath);
  });

  ipcMain.handle('file:save', async (_event, filePathOrObj, maybeContent) => {
    let targetPath = filePathOrObj;
    let content = maybeContent;
    if (filePathOrObj && typeof filePathOrObj === 'object') {
      targetPath = filePathOrObj.filePath;
      content = filePathOrObj.content;
    }

    if (typeof targetPath !== 'string' || !targetPath.trim()) {
      return saveWithDialog(null, content);
    }

    const resolved = path.resolve(targetPath);
    fs.writeFileSync(resolved, toCrlf(content), 'utf8');
    return {
      filePath: resolved,
      filename: path.basename(resolved)
    };
  });

  ipcMain.handle('dialog:saveFile', async (_event, defaultName, content) => {
    if (defaultName && typeof defaultName === 'object') {
      return saveWithDialog(defaultName.defaultName, defaultName.content);
    }
    return saveWithDialog(defaultName, content);
  });

  ipcMain.handle('settings:load', async () => {
    return loadSettingsFromDisk();
  });

  ipcMain.handle('settings:save', async (_event, settings) => {
    const current = loadSettingsFromDisk();
    const merged = {
      ...current,
      ...(settings && typeof settings === 'object' ? settings : {})
    };
    if (lastDialogDir || current.lastOpenedDir) {
      merged.lastOpenedDir = lastDialogDir || current.lastOpenedDir;
    }
    return saveSettingsToDisk(merged);
  });
}

function createMainWindow(initialCliFilePath) {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 700,
    show: false,
    backgroundColor: '#0b1120',
    title: 'cncCUT Pro — Eckert DIN',
    icon: path.join(__dirname, '../assets/icon.ico'),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, 'preload.cjs')
    }
  });

  mainWindow.once('ready-to-show', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.maximize();
      mainWindow.show();
    }
  });

  mainWindow.webContents.once('did-finish-load', () => {
    if (initialCliFilePath) {
      const payload = readFilePayload(initialCliFilePath);
      if (payload) {
        sendMenuAction('open-file', payload);
      }
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.loadFile(path.join(__dirname, '../src/renderer/index.html'));
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, commandLine) => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
      const cliFile = extractCliFilePath(commandLine);
      if (cliFile) {
        const payload = readFilePayload(cliFile);
        if (payload) {
          sendMenuAction('open-file', payload);
        }
      }
    }
  });

  app.whenReady().then(() => {
    buildApplicationMenu();
    registerIpcHandlers();
    const initialCliFile = extractCliFilePath(process.argv);
    createMainWindow(initialCliFile);
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
