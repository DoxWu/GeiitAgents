import { MAX_FILE_SIZE, SUPPORTED_FILE_TYPES } from '@/utils/constants';
import { formatFileSize } from '@/utils/format';

export function validateDocumentFile(file: File): string | null {
  const ext = file.name.substring(file.name.lastIndexOf('.')).toLowerCase();
  if (!SUPPORTED_FILE_TYPES.includes(ext)) return '不支持的文件类型: ' + ext;
  if (!file.size) return '文件为空，请重新选择。';
  if (file.size > MAX_FILE_SIZE) {
    return '文件过大: ' + formatFileSize(file.size) + '，最大支持 ' + formatFileSize(MAX_FILE_SIZE);
  }
  return null;
}
