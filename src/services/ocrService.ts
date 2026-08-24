import Tesseract from 'tesseract.js';
import { useSettingsStore } from '../store/useSettingsStore';

/**
 * OcrService — Tesseract.js OCR封装
 * 提供图片文字识别功能，支持中文+英文
 * 使用Worker模式，初始化一次后复用
 */
class OcrService {
  private worker: Tesseract.Worker | null = null;
  private initialized: boolean = false;
  private initializing: Promise<void> | null = null;

  /**
   * 初始化OCR Worker
   * @param language 语言模型，默认 chi_sim+eng
   */
  async initialize(language?: string): Promise<void> {
    if (this.initialized && this.worker) return;

    // 避免重复初始化
    if (this.initializing) {
      await this.initializing;
      return;
    }

    this.initializing = this._doInitialize(language);
    await this.initializing;
  }

  private async _doInitialize(language?: string): Promise<void> {
    try {
      const lang = language ?? useSettingsStore.getState().ocrLanguage ?? 'chi_sim+eng';
      this.worker = await Tesseract.createWorker(lang, 1, {
        logger: (m: Tesseract.LoggerMessage) => {
          if (m.status === 'recognizing text') {
            console.log(`OCR progress: ${Math.round(m.progress * 100)}%`);
          }
        },
      });
      this.initialized = true;
    } catch (error) {
      console.error('OCR initialization failed:', error);
      this.worker = null;
      this.initialized = false;
      throw new Error(`OCR初始化失败: ${(error as Error).message}`);
    } finally {
      this.initializing = null;
    }
  }

  /**
   * 识别图片中的文字
   * @param image 图片URL、File或Blob
   * @returns 识别出的文本
   */
  async recognize(image: string | File | Blob): Promise<string> {
    await this.initialize();

    if (!this.worker) {
      throw new Error('OCR Worker未初始化');
    }

    try {
      // 预处理：放大 + 灰度 + 对比度增强，显著提升手机截图的中文识别率。
      // 纯前端处理，图片不上传，符合本地隐私原则。
      const preprocessed = await this.preprocess(image);
      const result = await this.worker.recognize(preprocessed);
      return result.data.text;
    } catch (error) {
      console.error('OCR recognition failed:', error);
      throw new Error(`OCR识别失败: ${(error as Error).message}`);
    }
  }

  /**
   * 图像预处理：放大 2x + 灰度 + 对比度增强。
   * 手机截图分辨率低、字号小、彩色背景，是 Tesseract 最弱场景；
   * 放大与对比度增强可明显改善汉字清晰度与间隔识别。
   */
  private async preprocess(image: string | File | Blob): Promise<HTMLCanvasElement> {
    const img = await this.loadImage(image);
    const scale = 2;
    const canvas = document.createElement('canvas');
    canvas.width = Math.min(img.naturalWidth * scale, 4000);
    canvas.height = Math.min(img.naturalHeight * scale, 4000);
    const ctx = canvas.getContext('2d');
    if (!ctx) return this.fallbackCanvas(img);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    try {
      const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const data = imgData.data;
      const contrast = 1.35;
      const factor = (259 * (contrast + 255)) / (255 * (259 - contrast));
      for (let i = 0; i < data.length; i += 4) {
        const gray = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
        let v = factor * (gray - 128) + 128;
        v = v < 0 ? 0 : v > 255 ? 255 : v;
        data[i] = data[i + 1] = data[i + 2] = v;
      }
      ctx.putImageData(imgData, 0, 0);
    } catch {
      /* 跨域/安全限制时退回原图绘制（不影响后续识别） */
    }
    return canvas;
  }

  private fallbackCanvas(img: HTMLImageElement): HTMLCanvasElement {
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth || 800;
    canvas.height = img.naturalHeight || 600;
    canvas.getContext('2d')?.drawImage(img, 0, 0);
    return canvas;
  }

  private loadImage(image: string | File | Blob): Promise<HTMLImageElement> {
    return new Promise((resolve, reject) => {
      const img = new Image();
      const revoke = (url?: string) => {
        if (url) URL.revokeObjectURL(url);
      };
      img.onerror = () => {
        revoke(img.src.startsWith('blob:') ? img.src : undefined);
        reject(new Error('图片加载失败'));
      };
      if (typeof image === 'string') {
        img.onload = () => resolve(img);
        img.src = image;
      } else {
        const url = URL.createObjectURL(image);
        img.onload = () => {
          revoke(url);
          resolve(img);
        };
        img.src = url;
      }
    });
  }

  /**
   * 从识别文本中提取金额
   * 匹配模式：¥123.45, ￥123.45, 123.45元, 123.45
   * @param text OCR识别出的文本
   * @returns 提取到的金额数组
   */
  extractAmounts(text: string): number[] {
    const amounts: number[] = [];
    // 匹配 ¥123.45 / ￥123.45 / 123.45元 / 123.45
    const patterns = [
      /[¥￥]\s*(\d+(?:\.\d+)?)/g,
      /(\d+(?:\.\d{1,2})?)\s*元/g,
      /金额[：:]\s*(\d+(?:\.\d+)?)/g,
      /实付[：:]\s*(\d+(?:\.\d+)?)/g,
      /合计[：:]\s*(\d+(?:\.\d+)?)/g,
    ];

    for (const pattern of patterns) {
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(text)) !== null) {
        const amount = parseFloat(match[1]);
        if (!isNaN(amount) && amount > 0) {
          amounts.push(amount);
        }
      }
    }

    // 去重并返回
    return [...new Set(amounts)];
  }

  /**
   * 从识别文本中提取日期
   * @param text OCR识别出的文本
   * @returns ISO格式日期字符串
   */
  extractDate(text: string): string | null {
    // 匹配 2024-01-15 / 2024/01/15 / 2024年1月15日
    const patterns = [
      /(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/,
      /(\d{4})年(\d{1,2})月(\d{1,2})日/,
    ];

    for (const pattern of patterns) {
      const match = text.match(pattern);
      if (match) {
        const year = parseInt(match[1]);
        const month = parseInt(match[2]);
        const day = parseInt(match[3]);
        const date = new Date(year, month - 1, day);
        if (!isNaN(date.getTime())) {
          return date.toISOString().split('T')[0];
        }
      }
    }

    return null;
  }

  /**
   * 终止OCR Worker，释放资源
   */
  async terminate(): Promise<void> {
    if (this.worker) {
      try {
        await this.worker.terminate();
      } catch (error) {
        console.error('OCR termination error:', error);
      }
      this.worker = null;
      this.initialized = false;
    }
  }

  /**
   * 检查Worker是否已初始化
   */
  isInitialized(): boolean {
    return this.initialized;
  }
}

/** OCR服务单例 */
export const ocrService = new OcrService();
