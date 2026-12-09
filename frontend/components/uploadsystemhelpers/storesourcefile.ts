import { FormType, SourceFormat } from '@/config/macros/formdetails';
import ailogger from '@/ailogger';

export const SOURCE_FILE_UPLOAD_ENDPOINT = '/api/files/upload';

export interface SourceFileStorageScope {
  schema: string;
  plotID: number;
  plotName: string;
  plotCensusNumber: number;
  formType: FormType;
  sourceFormat: SourceFormat;
}

export interface SourceFilesNotStored {
  scope: SourceFileStorageScope | null;
  files: File[];
}

export type SourceFileStorageOutcome = { stored: true } | { stored: false; reason: string };

export async function storeSourceFile(file: File, scope: SourceFileStorageScope): Promise<SourceFileStorageOutcome> {
  const params = new URLSearchParams({
    fileName: file.name,
    schema: scope.schema,
    plotID: scope.plotID.toString(),
    plotName: scope.plotName.trim(),
    census: scope.plotCensusNumber.toString(),
    formType: scope.formType,
    sourceFormat: scope.sourceFormat
  });
  const formData = new FormData();
  formData.append(file.name, file);

  let response: Response;
  try {
    response = await fetch(`${SOURCE_FILE_UPLOAD_ENDPOINT}?${params.toString()}`, { method: 'POST', body: formData });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    ailogger.warn(`Source file ${file.name} was not stored: the request failed (${reason}).`);
    return { stored: false, reason };
  }
  if (response.ok) return { stored: true };
  const reason = `storage answered ${response.status}`;
  ailogger.warn(`Source file ${file.name} was not stored: ${reason}.`);
  return { stored: false, reason };
}
