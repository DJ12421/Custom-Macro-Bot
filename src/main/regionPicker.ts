import { BrowserWindow, screen as electronScreen } from 'electron';
import { captureDesktop } from './capabilities/screen';
import type { WindowInfo } from '../shared/workflow';

export type PickedRegion = {
  x: number;
  y: number;
  width: number;
  height: number;
  color: string;
  relativeTo: 'target' | 'screen';
};
export type PickedPoint = { x: number; y: number };

type PickerMode = 'point' | 'region';
type CapturePreview = {
  image: Electron.NativeImage;
  bounds: Electron.Rectangle;
  origin: PickedPoint;
  relativeTo: 'target' | 'screen';
};

let pickerPromise: Promise<BrowserWindow> | undefined;

const pickerHtml = `<!doctype html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box}html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#05070c;font:13px sans-serif}
body{cursor:crosshair}.tip{position:fixed;top:8px;left:8px;padding:8px 10px;border:1px solid #475569;border-radius:6px;color:white;background:#111827e8}
.preview{position:fixed;inset:0;width:100%;height:100%;object-fit:fill;pointer-events:none}
.box{position:fixed;border:2px solid #38bdf8;background:#38bdf833;pointer-events:none}.cross{position:fixed;width:22px;height:22px;border:2px solid #7c8cff;border-radius:50%;transform:translate(-50%,-50%);pointer-events:none;box-shadow:0 0 0 1px #111827}
.cross:after{content:'';position:absolute;inset:8px;background:#fff;border-radius:50%}[hidden]{display:none!important}
</style></head><body><img class="preview"><div class="tip"></div><div class="box" hidden></div><div class="cross" hidden></div><script>
const preview=document.querySelector('.preview'),tip=document.querySelector('.tip'),box=document.querySelector('.box'),cross=document.querySelector('.cross');let mode='point',start;
window.setPickerMode=(next,image)=>{mode=next;preview.src=image;start=undefined;box.hidden=true;cross.hidden=true;tip.textContent=mode==='point'?'Click a location | Esc to cancel':'Drag to select | Esc to cancel';document.title='READY:'+mode+':'+Date.now()};
addEventListener('mousemove',e=>{if(mode==='point'){cross.hidden=false;cross.style.left=e.clientX+'px';cross.style.top=e.clientY+'px';return}if(!start)return;Object.assign(box.style,{left:Math.min(start.x,e.clientX)+'px',top:Math.min(start.y,e.clientY)+'px',width:Math.abs(e.clientX-start.x)+'px',height:Math.abs(e.clientY-start.y)+'px'})});
addEventListener('mousedown',e=>{if(mode!=='region')return;start={x:e.clientX,y:e.clientY};box.hidden=false});
addEventListener('mouseup',e=>{if(mode!=='region'||!start)return;const value={x:Math.round(Math.min(start.x,e.clientX)),y:Math.round(Math.min(start.y,e.clientY)),width:Math.max(1,Math.round(Math.abs(e.clientX-start.x))),height:Math.max(1,Math.round(Math.abs(e.clientY-start.y)))};document.title='REGION:'+JSON.stringify(value)});
addEventListener('click',e=>{if(mode==='point')document.title='POINT:'+JSON.stringify({x:Math.round(e.clientX),y:Math.round(e.clientY)})});
addEventListener('keydown',e=>{if(e.key==='Escape')document.title='CANCEL'});
</script></body></html>`;

async function createPicker(parent: BrowserWindow): Promise<BrowserWindow> {
  const picker = new BrowserWindow({
    parent,
    show: false,
    frame: false,
    resizable: true,
    alwaysOnTop: true,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  picker.on('closed', () => {
    pickerPromise = undefined;
  });
  try {
    await picker.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(pickerHtml)}`);
  } catch (error) {
    if (!picker.isDestroyed()) picker.destroy();
    throw error;
  }
  return picker;
}

function getPicker(parent: BrowserWindow): Promise<BrowserWindow> {
  pickerPromise ??= createPicker(parent).catch((error: unknown) => {
    pickerPromise = undefined;
    throw error;
  });
  return pickerPromise;
}

async function captureTarget(target: WindowInfo): Promise<CapturePreview> {
  const capture = await captureDesktop(target.bounds, true);
  return {
    ...capture,
    origin: { x: capture.bounds.x - target.bounds.x, y: capture.bounds.y - target.bounds.y },
    relativeTo: 'target',
  };
}

async function captureScreen(): Promise<CapturePreview> {
  const capture = await captureDesktop();
  return { ...capture, origin: capture.bounds, relativeTo: 'screen' };
}

export function preparePicker(parent: BrowserWindow): void {
  void getPicker(parent).catch(() => {
    pickerPromise = undefined;
  });
}

async function showPicker<T>(
  parent: BrowserWindow,
  capture: CapturePreview,
  mode: PickerMode,
  parse: (title: string, scaleX: number, scaleY: number) => T | undefined,
): Promise<T | undefined> {
  const picker = await getPicker(parent);
  const area = electronScreen.getDisplayMatching(parent.getBounds()).workArea;
  const scale = Math.min(area.width / capture.bounds.width, area.height / capture.bounds.height);
  const bounds =
    capture.relativeTo === 'target'
      ? electronScreen.screenToDipRect(null, capture.bounds)
      : {
          x: area.x + Math.floor((area.width - capture.bounds.width * scale) / 2),
          y: area.y + Math.floor((area.height - capture.bounds.height * scale) / 2),
          width: Math.max(1, Math.floor(capture.bounds.width * scale)),
          height: Math.max(1, Math.floor(capture.bounds.height * scale)),
        };
  picker.setBounds(bounds);
  const content = picker.getContentBounds();
  const scaleX = capture.bounds.width / content.width;
  const scaleY = capture.bounds.height / content.height;
  const preview = capture.image.resize({ width: content.width, height: content.height });
  await picker.webContents.executeJavaScript(
    `window.setPickerMode(${JSON.stringify(mode)},${JSON.stringify(preview.toDataURL())})`,
  );
  return new Promise((resolve) => {
    let done = false;
    const finish = (value?: T) => {
      if (done) return;
      done = true;
      picker.removeListener('page-title-updated', onTitle);
      picker.removeListener('hide', cancel);
      picker.removeListener('closed', cancel);
      picker.removeListener('blur', cancel);
      if (!picker.isDestroyed()) picker.hide();
      resolve(value);
    };
    const cancel = () => finish();
    const onTitle = (event: Electron.Event, title: string) => {
      event.preventDefault();
      if (title === 'CANCEL') return finish();
      const value = parse(title, scaleX, scaleY);
      if (value !== undefined) finish(value);
    };
    picker.on('page-title-updated', onTitle);
    picker.once('hide', cancel);
    picker.once('closed', cancel);
    picker.once('blur', cancel);
    picker.showInactive();
    picker.focus();
  });
}

function sampledColor(image: Electron.NativeImage, x: number, y: number): string {
  const pixel = image.crop({ x, y, width: 1, height: 1 }).toBitmap();
  return `#${pixel[2]!.toString(16).padStart(2, '0')}${pixel[1]!.toString(16).padStart(2, '0')}${pixel[0]!.toString(16).padStart(2, '0')}`;
}

export async function pickPoint(
  parent: BrowserWindow,
  target: WindowInfo,
): Promise<PickedPoint | undefined> {
  const capture = await captureTarget(target);
  return showPicker(parent, capture, 'point', (title, scaleX, scaleY) => {
    if (!title.startsWith('POINT:')) return undefined;
    try {
      const point = JSON.parse(title.slice(6)) as PickedPoint;
      const x = Math.floor(point.x * scaleX);
      const y = Math.floor(point.y * scaleY);
      if (x >= 0 && y >= 0 && x < capture.bounds.width && y < capture.bounds.height)
        return { x: capture.origin.x + x, y: capture.origin.y + y };
      return undefined;
    } catch {
      return undefined;
    }
  });
}

async function pickRegionFromCapture(
  parent: BrowserWindow,
  capture: CapturePreview,
): Promise<PickedRegion | undefined> {
  const region = await showPicker<Omit<PickedRegion, 'color' | 'relativeTo'>>(
    parent,
    capture,
    'region',
    (title, scaleX, scaleY) => {
      if (!title.startsWith('REGION:')) return undefined;
      try {
        const value = JSON.parse(title.slice(7)) as Electron.Rectangle;
        const x = Math.floor(value.x * scaleX);
        const y = Math.floor(value.y * scaleY);
        const width = Math.min(
          capture.bounds.width - x,
          Math.ceil((value.x + value.width) * scaleX) - x,
        );
        const height = Math.min(
          capture.bounds.height - y,
          Math.ceil((value.y + value.height) * scaleY) - y,
        );
        if (x >= 0 && y >= 0 && width > 0 && height > 0) return { x, y, width, height };
        return undefined;
      } catch {
        return undefined;
      }
    },
  );
  if (!region) return undefined;
  return {
    ...region,
    x: capture.origin.x + region.x,
    y: capture.origin.y + region.y,
    color: sampledColor(capture.image, region.x, region.y),
    relativeTo: capture.relativeTo,
  };
}

export async function pickRegion(
  parent: BrowserWindow,
  target: WindowInfo,
): Promise<PickedRegion | undefined> {
  return pickRegionFromCapture(parent, await captureTarget(target));
}

export async function pickScreenRegion(parent: BrowserWindow): Promise<PickedRegion | undefined> {
  return pickRegionFromCapture(parent, await captureScreen());
}
