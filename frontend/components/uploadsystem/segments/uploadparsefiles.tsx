'use client';
import {
  Alert,
  Box,
  Button as JoyButton,
  Card,
  CardContent,
  Checkbox,
  Chip,
  DialogActions,
  DialogContent,
  DialogTitle,
  Modal,
  ModalDialog,
  Sheet,
  Stack,
  Typography
} from '@mui/joy';
import { formatFileSize, MAX_SINGLE_REQUEST_FILE_SIZE_BYTES, MAX_SINGLE_REQUEST_FILE_SIZE_MB, UploadParseFilesProps } from '@/config/macros/uploadsystemmacros';
// Using Box layout instead of Grid for better compatibility
import { DropzoneCompact } from '@/components/uploadsystemhelpers/dropzonecompact';
import { FileListEnhanced } from '@/components/uploadsystemhelpers/filelistenhanced';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { FileWithPath } from 'react-dropzone';
import {
  FileRow,
  FormType,
  RequiredTableHeadersByFormType,
  SourceFormat,
  TableHeadersByFormType,
  uploadsWholeFileInOneRequest
} from '@/config/macros/formdetails';
import { MAX_MEASUREMENT_FILE_ID_LENGTH, measurementFileIDLength, measurementFileIDValidationError, sanitizeUploadFileName } from '@/lib/uploads/file-names';
import InfoIcon from '@mui/icons-material/Info';
import CheckCircleIcon from '@mui/icons-material/CheckCircle';
import ErrorOutlineIcon from '@mui/icons-material/ErrorOutline';
import WarningAmberIcon from '@mui/icons-material/WarningAmber';
import TuneIcon from '@mui/icons-material/Tune';
import { UploadMode } from '@/config/uploadmodes';
import ColumnMappingDialog from './columnmappingdialog';
import { mappingApplies, seedMapping, validateMapping } from '@/lib/column-mapping/mapping';
import { ColumnMapping, CsvSourceMetadata } from '@/lib/column-mapping/types';
import { DelimiterIssue, DelimiterIssueCode } from '@/components/uploadsystemhelpers/delimiterdetection';
import Papa from 'papaparse';
import { usePlotContext } from '@/app/contexts/compat-hooks';
import { toFiniteNumberOrNull } from '@/config/errorsexplorer';
import { makeLegacyCsvHeaderKey } from '@/lib/column-mapping/fields';
import { transformMeasurementValue } from '@/lib/column-mapping/measurement-rows';
import { validateQuadratsRow } from '@/lib/db/definitions/zones';
import {
  acknowledgmentCoversLayout,
  buildQuadratOverlapAcknowledgment,
  isBlankQuadratPaddingRow,
  QUADRAT_OVERLAP_ACKNOWLEDGMENT_STATEMENT,
  toQuadratGeometry,
  validateQuadratCollectionDetailed,
  type QuadratOverlapSummary
} from '@/lib/provisioning/quadrat-collection-validation';
import type { QuadratCsvRow } from '@/lib/provisioning/types';
import { MAX_GENERATED_QUADRATS } from '@/lib/provisioning/grid-generator';
import { MAX_REFERENCE_UPLOAD_ROWS } from '@/lib/uploads/reference-upload-limits';
import { MAX_UPLOAD_FILE_BYTES, uploadFileSizeSelectionIssue } from '@/lib/uploads/upload-request-limits';

export interface FileValidationStatus {
  fileName: string;
  isValid: boolean;
  issues: DelimiterIssue[];
  detectedHeaders: string[];
}

// Header-coverage failures are rescued by a valid column mapping (the whole point of mapping
// is to satisfy required fields from differently-named columns); structural issues are not.
const HEADER_COVERAGE_ISSUE_CODES = new Set([DelimiterIssueCode.MISSING_REQUIRED_COLUMNS, DelimiterIssueCode.TOO_FEW_COLUMNS]);

function isHeaderCoverageIssue(issue: DelimiterIssue): boolean {
  return HEADER_COVERAGE_ISSUE_CODES.has(issue.code);
}

export interface QuadratPreflightIssue {
  rowIndex: number;
  quadratName: string;
  message: string;
}

// A file recorded against the wrong corner can fail bounds for most/all rows plus two overlap
// entries per colliding pair — easily hundreds of lines. Cap what's rendered per file and let the
// list scroll within its own panel instead of relying on an ancestor that clips overflow (see
// uploadparsefiles.tsx page shell's `maxHeight: '90vh', overflow: 'hidden'`).
const MAX_QUADRAT_ISSUES_SHOWN_PER_FILE = 20;
const QUADRAT_ISSUES_LIST_MAX_HEIGHT_PX = 320;

/**
 * Parses one Quadrats-form file the same way UploadFireSQL does for that form: Papa.parse with
 * makeLegacyCsvHeaderKey(FormType.quadrats) (identity header normalization — quadrats CSVs are not
 * measurements-aliased) and transformMeasurementValue per cell (NA/NULL/'' -> null, otherwise
 * pass-through, since none of the measurement-only transform branches apply to this form). Reusing
 * these exact functions, rather than re-deriving header/cell handling here, is what keeps this
 * preflight's verdict from disagreeing with what actually gets uploaded.
 */
function createPreflightAbortError(): Error {
  const error = new Error('Quadrat preflight parsing was cancelled');
  error.name = 'AbortError';
  return error;
}

export function parseQuadratFileRows(file: File, delimiter: string | undefined, signal?: AbortSignal): Promise<FileRow[]> {
  return new Promise((resolve, reject) => {
    const rows: FileRow[] = [];
    let parser: { abort: () => void } | null = null;
    let settled = false;

    const removeAbortListener = () => signal?.removeEventListener('abort', handleAbort);
    const resolveOnce = () => {
      if (settled) return;
      settled = true;
      removeAbortListener();
      resolve(rows);
    };
    const rejectOnce = (error: Error) => {
      if (settled) return;
      settled = true;
      removeAbortListener();
      reject(error);
    };
    const handleAbort = () => {
      if (settled) return;
      settled = true;
      removeAbortListener();
      parser?.abort();
      reject(createPreflightAbortError());
    };

    if (signal?.aborted) {
      rejectOnce(createPreflightAbortError());
      return;
    }
    signal?.addEventListener('abort', handleAbort, { once: true });

    Papa.parse<FileRow>(file, {
      delimiter,
      header: true,
      skipEmptyLines: true,
      transformHeader: makeLegacyCsvHeaderKey(FormType.quadrats),
      transform: (value: string, field: string) => transformMeasurementValue(value, field, FormType.quadrats) as string,
      chunk: (results, chunkParser) => {
        parser = chunkParser;
        if (settled || signal?.aborted) {
          chunkParser.abort();
          return;
        }
        rows.push(...results.data);
      },
      complete: resolveOnce,
      error: (err: Error) => rejectOnce(err)
    });
  });
}

export default function UploadParseFiles(props: Readonly<UploadParseFilesProps>) {
  const {
    uploadForm,
    uploadMode,
    sourceFormat,
    acceptedFiles,
    dataViewActive,
    setDataViewActive,
    handleInitialSubmit,
    handleAddFile,
    handleReplaceFile,
    handleRemoveFile,
    selectedDelimiters,
    setSelectedDelimiters,
    columnMappings,
    setColumnMappingForFile,
    quadratOverlapAcknowledgment,
    setQuadratOverlapAcknowledgment,
    serverQuadratOverlapSummaries,
    clearServerQuadratOverlapSummaries
  } = props;

  const [fileToReplace, setFileToReplace] = useState<FileWithPath | null>(null);
  const [showHeaderHelp, setShowHeaderHelp] = useState<boolean>(false);
  const [fileValidationStatuses, setFileValidationStatuses] = useState<Record<string, FileValidationStatus>>({});
  const [mappingOpen, setMappingOpen] = useState<boolean>(false);

  const isQuadratsForm = uploadForm === FormType.quadrats;
  const currentPlot = usePlotContext();
  const plotDimensionX = toFiniteNumberOrNull(currentPlot?.dimensionX);
  const plotDimensionY = toFiniteNumberOrNull(currentPlot?.dimensionY);

  const [quadratPreflightIssuesByFile, setQuadratPreflightIssuesByFile] = useState<Record<string, QuadratPreflightIssue[]>>({});
  // Overlap findings are kept separate from blocking issues: overlapping footprints can be
  // genuine field measurements, so they warn and require acknowledgment instead of refusing.
  const [quadratOverlapWarningsByFile, setQuadratOverlapWarningsByFile] = useState<Record<string, QuadratPreflightIssue[]>>({});
  const [localQuadratOverlapSummaries, setLocalQuadratOverlapSummaries] = useState<QuadratOverlapSummary[]>([]);
  const [quadratPreflightRunning, setQuadratPreflightRunning] = useState<boolean>(false);
  // True when the file parsed as geometry but the plot's DimensionX/DimensionY are unset. This is
  // an advisory warning: overlap and duplicate-name checks still run without plot bounds.
  const [quadratPlotDimensionsUnvalidated, setQuadratPlotDimensionsUnvalidated] = useState<boolean>(false);

  // Advisory preflight only (the write boundary owns server-side enforcement): parses every accepted
  // quadrat file with the same header/cell conventions the real upload uses, converts each row to
  // geometry, and runs the shared collection validator against the current plot.
  // Re-runs whenever the inputs that change its verdict change.
  useEffect(() => {
    if (!isQuadratsForm || acceptedFiles.length === 0) {
      setQuadratPreflightIssuesByFile({});
      setQuadratOverlapWarningsByFile({});
      setLocalQuadratOverlapSummaries([]);
      setQuadratPreflightRunning(false);
      setQuadratPlotDimensionsUnvalidated(false);
      return;
    }

    let cancelled = false;
    const abortController = new AbortController();
    setQuadratPreflightRunning(true);

    (async () => {
      const nextIssuesByFile: Record<string, QuadratPreflightIssue[]> = {};
      const nextOverlapWarningsByFile: Record<string, QuadratPreflightIssue[]> = {};
      const nextOverlapSummaries: QuadratOverlapSummary[] = [];
      let dimensionsUnvalidated = false;
      let parsedGeometry: { fileName: string; rows: QuadratCsvRow[]; originalRowIndexes: number[] } | null = null;

      const file = acceptedFiles[0];
      if (file) {
        let rows: FileRow[] | null = null;
        try {
          rows = await parseQuadratFileRows(file, selectedDelimiters[file.name], abortController.signal);
        } catch (parseError: unknown) {
          if (parseError instanceof Error && parseError.name === 'AbortError') return;
          const message = parseError instanceof Error ? parseError.message : String(parseError);
          nextIssuesByFile[file.name] = [{ rowIndex: -1, quadratName: '(file)', message: `Could not parse ${file.name}: ${message}` }];
        }

        const fileIssues: QuadratPreflightIssue[] = [];

        try {
          const geometryRows: QuadratCsvRow[] = [];
          const originalRowIndexes: number[] = [];

          rows?.forEach((row, rowIndex) => {
            const geometry = toQuadratGeometry(row);
            if (!geometry) {
              if (isBlankQuadratPaddingRow(row)) return;
              // A null conversion is a blocking scalar issue, not a row to silently drop — reuse the
              // real per-row validator so this preflight's reasons agree with what the row actually fails.
              const scalarErrors = validateQuadratsRow(row);
              const fallbackName = row.quadrat?.trim() || `(row ${rowIndex + 1})`;
              const message = scalarErrors ? Object.values(scalarErrors).join(' ') : `Row ${rowIndex + 1} could not be read as quadrat geometry.`;
              fileIssues.push({ rowIndex, quadratName: fallbackName, message });
              return;
            }
            originalRowIndexes.push(rowIndex);
            geometryRows.push(geometry);
          });

          if (geometryRows.length > MAX_GENERATED_QUADRATS) {
            fileIssues.push({
              rowIndex: -1,
              quadratName: '(file)',
              message: `${file.name} contains ${geometryRows.length} usable quadrat rows; the maximum is ${MAX_GENERATED_QUADRATS}.`
            });
          } else if (geometryRows.length > 0) {
            parsedGeometry = { fileName: file.name, rows: geometryRows, originalRowIndexes };
          } else if (rows && rows.length > 0 && fileIssues.length === 0) {
            fileIssues.push({ rowIndex: -1, quadratName: '(file)', message: `${file.name} contains no usable quadrat rows.` });
          }
        } catch (geometryError: unknown) {
          const message = geometryError instanceof Error ? geometryError.message : String(geometryError);
          fileIssues.push({
            rowIndex: -1,
            quadratName: '(file)',
            message: `Could not validate quadrat geometry for ${file.name}: ${message}`
          });
        }

        if (fileIssues.length > 0 && !nextIssuesByFile[file.name]) {
          nextIssuesByFile[file.name] = fileIssues.sort((a, b) => a.rowIndex - b.rowIndex);
        }
      }

      const plotBoundsUsable = plotDimensionX !== null && plotDimensionX > 0 && plotDimensionY !== null && plotDimensionY > 0;
      if (parsedGeometry && !plotBoundsUsable) {
        dimensionsUnvalidated = true;
      }

      if (parsedGeometry) {
        const validation = validateQuadratCollectionDetailed(
          parsedGeometry.rows,
          plotBoundsUsable ? { dimensionX: plotDimensionX, dimensionY: plotDimensionY } : null
        );
        validation.fatalIssues.forEach(issue => {
          const sourceRowIndex = parsedGeometry?.originalRowIndexes[issue.rowIndex] ?? issue.rowIndex;
          const list = nextIssuesByFile[parsedGeometry.fileName] ?? [];
          list.push({ rowIndex: sourceRowIndex, quadratName: issue.quadratName, message: issue.message });
          nextIssuesByFile[parsedGeometry.fileName] = list;
        });
        if (validation.overlapSummary) {
          nextOverlapSummaries.push(validation.overlapSummary);
          nextOverlapWarningsByFile[parsedGeometry.fileName] = validation.overlapSummary.pairs.map(pair => ({
            rowIndex: -1,
            quadratName: '(layout)',
            message: pair.message
          }));
        }
      }

      if (!cancelled) {
        Object.values(nextIssuesByFile).forEach(issues => issues.sort((a, b) => a.rowIndex - b.rowIndex));
        Object.values(nextOverlapWarningsByFile).forEach(warnings => warnings.sort((a, b) => a.rowIndex - b.rowIndex));
        setQuadratPreflightIssuesByFile(nextIssuesByFile);
        setQuadratOverlapWarningsByFile(nextOverlapWarningsByFile);
        setLocalQuadratOverlapSummaries(nextOverlapSummaries);
        setQuadratPlotDimensionsUnvalidated(dimensionsUnvalidated);
        setQuadratPreflightRunning(false);
      }
    })();

    return () => {
      cancelled = true;
      abortController.abort();
    };
  }, [isQuadratsForm, acceptedFiles, selectedDelimiters, plotDimensionX, plotDimensionY]);

  const quadratPreflightHasIssues = useMemo(
    () => Object.values(quadratPreflightIssuesByFile).some(issues => issues.length > 0),
    [quadratPreflightIssuesByFile]
  );

  const quadratPreflightTotalIssueCount = useMemo(
    () => Object.values(quadratPreflightIssuesByFile).reduce((total, issues) => total + issues.length, 0),
    [quadratPreflightIssuesByFile]
  );

  const allQuadratOverlapSummaries = useMemo(() => {
    const bySignature = new Map<string, QuadratOverlapSummary>();
    [...localQuadratOverlapSummaries, ...serverQuadratOverlapSummaries].forEach(summary => bySignature.set(summary.layoutSignature, summary));
    return [...bySignature.values()];
  }, [localQuadratOverlapSummaries, serverQuadratOverlapSummaries]);
  const currentOverlapSignatures = useMemo(() => allQuadratOverlapSummaries.map(summary => summary.layoutSignature), [allQuadratOverlapSummaries]);
  const quadratPreflightHasOverlapWarnings = allQuadratOverlapSummaries.length > 0;
  const quadratOverlapsAcknowledged =
    currentOverlapSignatures.length > 0 && currentOverlapSignatures.every(signature => acknowledgmentCoversLayout(quadratOverlapAcknowledgment, signature));

  // Overlaps block Continue only until the uploader confirms them. The acknowledgment is also
  // sent (and required) server-side, so unchecking cannot be bypassed by skipping the preflight.
  const quadratOverlapsUnacknowledged = quadratPreflightHasOverlapWarnings && !quadratOverlapsAcknowledged;

  const quadratPreflightBlocksContinue = isQuadratsForm && (quadratPreflightRunning || quadratPreflightHasIssues || quadratOverlapsUnacknowledged);

  const handleFileChange = async (newFiles: FileWithPath[]) => {
    if (isQuadratsForm) {
      const nextFile = newFiles[0];
      if (!nextFile) return;
      if (acceptedFiles.length > 0) {
        setFileToReplace(nextFile);
      } else {
        handleAddFile(nextFile);
      }
      return;
    }

    for (const file of newFiles) {
      const existingFile = acceptedFiles.find(f => f.name === file.name);
      if (existingFile) {
        setFileToReplace(file);
      } else {
        handleAddFile(file);
      }
    }
  };

  const handleDelimiterChange = useCallback(
    (fileName: string, delimiter: string) => {
      // The file preview re-reports the selected delimiter every time it mounts, including when
      // the server's overlap refusal returns the uploader to this step (#512).
      if (selectedDelimiters[fileName] === delimiter) return;
      setQuadratOverlapAcknowledgment(null);
      clearServerQuadratOverlapSummaries();
      setSelectedDelimiters(prev => ({
        ...prev,
        [fileName]: delimiter
      }));
    },
    [clearServerQuadratOverlapSummaries, selectedDelimiters, setQuadratOverlapAcknowledgment, setSelectedDelimiters]
  );

  const handleValidationStatusChange = useCallback((fileName: string, isValid: boolean, issues: DelimiterIssue[], detectedHeaders: string[]) => {
    setFileValidationStatuses(prev => ({
      ...prev,
      [fileName]: { fileName, isValid, issues, detectedHeaders }
    }));
  }, []);

  // Column mapping applies to the CSV measurements flow only; ArcGIS workbooks map at pre-flight
  // and revision uploads validate against app-export headers instead.
  const mappingEnabled = uploadForm === 'measurements' && uploadMode !== UploadMode.REVISIONS && sourceFormat !== SourceFormat.arcgis_xlsx;

  const [mappingFile, setMappingFile] = useState<string | null>(null);

  const metadataFor = useCallback(
    (fileName: string): CsvSourceMetadata | null => {
      if (!mappingEnabled) return null;
      const status = fileValidationStatuses[fileName];
      return status && status.detectedHeaders.length > 0 ? { format: SourceFormat.csv, headers: status.detectedHeaders } : null;
    },
    [mappingEnabled, fileValidationStatuses]
  );

  const effectiveMappingFor = useCallback(
    (fileName: string): ColumnMapping | null => {
      const meta = metadataFor(fileName);
      if (!meta) return null;
      const stored = columnMappings?.[fileName];
      if (stored && mappingApplies(stored, meta.headers)) return stored;
      return seedMapping(meta);
    },
    [metadataFor, columnMappings]
  );

  // The mapping must resolve against every selected file's headers, not just the seeding file's.
  // Compute each file's validity ONCE per render: seedMapping + validateMapping are otherwise re-run
  // for every file by each consumer (mappingValid, fileEffectivelyValid, allValidationIssues, JSX).
  const perFileMappingValid = useMemo(() => {
    const out = new Map<string, boolean>();
    if (mappingEnabled) {
      for (const file of acceptedFiles) {
        const meta = metadataFor(file.name);
        const effective = meta ? effectiveMappingFor(file.name) : null;
        out.set(file.name, Boolean(meta && effective && validateMapping(effective, meta).valid));
      }
    }
    return out;
  }, [acceptedFiles, mappingEnabled, metadataFor, effectiveMappingFor]);

  const mappingValidForFile = useCallback((fileName: string): boolean => perFileMappingValid.get(fileName) ?? false, [perFileMappingValid]);

  const mappingValid = useMemo(
    () => acceptedFiles.length > 0 && acceptedFiles.every(file => mappingValidForFile(file.name)),
    [acceptedFiles, mappingValidForFile]
  );

  const arcgisValidationIssues = useMemo(() => {
    if (sourceFormat !== SourceFormat.arcgis_xlsx) return [];
    const issues: { fileName: string; issues: string[] }[] = [];
    if (acceptedFiles.length !== 1) {
      issues.push({
        fileName: 'ArcGIS workbook',
        issues: [`ArcGIS import accepts exactly one .xlsx workbook. ${acceptedFiles.length} files are selected.`]
      });
    }
    acceptedFiles.forEach(file => {
      if (!file.name.toLowerCase().endsWith('.xlsx')) {
        issues.push({ fileName: file.name, issues: ['ArcGIS import requires a .xlsx workbook.'] });
      }
    });
    return issues;
  }, [acceptedFiles, sourceFormat]);

  // temporarymeasurements.FileID is varchar(50) and every server write boundary
  // rejects longer names. Surface it at selection time so the user is not told
  // only after uploading, and so it blocks both the CSV and ArcGIS paths.
  const fileNameLengthIssues = useMemo(() => {
    if (uploadForm !== 'measurements') return [];
    const issues: { fileName: string; issues: string[] }[] = [];
    acceptedFiles.forEach(file => {
      const rawError = measurementFileIDValidationError(file.name);
      const storedFileName = sanitizeUploadFileName(file.name);
      const storedError = measurementFileIDValidationError(storedFileName);
      const error =
        rawError ??
        (storedError
          ? `After unsupported characters are replaced, the stored file name would be ${measurementFileIDLength(storedFileName)} characters. ` +
            `Measurement file names must be ${MAX_MEASUREMENT_FILE_ID_LENGTH} characters or fewer.`
          : null);
      if (error) issues.push({ fileName: file.name, issues: [error] });
    });
    return issues;
  }, [acceptedFiles, uploadForm]);

  // Reference files are buffered and committed whole. This byte limit bounds input size;
  // a separate row limit bounds DB work when parsing and on the server.
  const singleRequestFileSizeIssues = useMemo(() => {
    if (!uploadForm || !uploadsWholeFileInOneRequest(uploadForm)) return [];
    return acceptedFiles
      .filter(file => file.size > MAX_SINGLE_REQUEST_FILE_SIZE_BYTES)
      .map(file => ({
        fileName: file.name,
        issues: [
          `${formatFileSize(file.size)} exceeds the ${MAX_SINGLE_REQUEST_FILE_SIZE_MB} MB limit for ${uploadForm} uploads, which are sent as a ` +
            `single request. Split the file into smaller files and select them together — one upload replaces the table once, across every file.`
        ]
      }));
  }, [acceptedFiles, uploadForm]);

  // Measurement files are bounded server-side at MAX_UPLOAD_FILE_BYTES (413); block them here
  // instead of letting the uploader wait for a rejected upload.
  const uploadFileSizeIssues = useMemo(() => {
    if (uploadForm !== FormType.measurements) return [];
    return acceptedFiles
      .filter(file => file.size > MAX_UPLOAD_FILE_BYTES)
      .map(file => ({ fileName: file.name, issues: [uploadFileSizeSelectionIssue(file.size, sourceFormat ?? null)] }));
  }, [acceptedFiles, sourceFormat, uploadForm]);

  // A file passes when its own header validation succeeded, or when a confirmed column mapping
  // covers its header-coverage gaps (structural issues like inconsistent column counts still block).
  const fileEffectivelyValid = useCallback(
    (fileName: string): boolean => {
      const status = fileValidationStatuses[fileName];
      if (!status) return false;
      if (status.isValid) return true;
      return mappingValidForFile(fileName) && status.issues.every(isHeaderCoverageIssue);
    },
    [fileValidationStatuses, mappingValidForFile]
  );

  // Check if all files have been validated and are valid
  const allFilesValid = useMemo(() => {
    if (acceptedFiles.length === 0) return false;
    if (fileNameLengthIssues.length > 0) return false;
    if (singleRequestFileSizeIssues.length > 0) return false;
    if (uploadFileSizeIssues.length > 0) return false;
    // ArcGIS .xlsx uploads bypass CSV header validation; the workbook contents are validated at pre-flight.
    if (sourceFormat === SourceFormat.arcgis_xlsx) return arcgisValidationIssues.length === 0;
    return acceptedFiles.every(file => fileEffectivelyValid(file.name));
  }, [
    acceptedFiles,
    arcgisValidationIssues.length,
    fileEffectivelyValid,
    fileNameLengthIssues.length,
    singleRequestFileSizeIssues.length,
    sourceFormat,
    uploadFileSizeIssues.length
  ]);

  // Get all validation issues across all files
  const allValidationIssues = useMemo(() => {
    const issues: { fileName: string; issues: string[] }[] = [];
    acceptedFiles.forEach(file => {
      const status = fileValidationStatuses[file.name];
      if (status && !fileEffectivelyValid(file.name) && status.issues.length > 0) {
        // When a confirmed mapping covers the header-coverage gaps, hide those resolved messages so
        // only the structural blockers that still keep the file from validating are surfaced.
        const surfaced = mappingValidForFile(file.name) ? status.issues.filter(issue => !isHeaderCoverageIssue(issue)) : status.issues;
        if (surfaced.length > 0) {
          issues.push({ fileName: file.name, issues: surfaced.map(i => i.message) });
        }
      }
    });
    const base = sourceFormat === SourceFormat.arcgis_xlsx ? [...arcgisValidationIssues, ...issues] : issues;
    return [...fileNameLengthIssues, ...singleRequestFileSizeIssues, ...uploadFileSizeIssues, ...base];
  }, [
    acceptedFiles,
    arcgisValidationIssues,
    fileEffectivelyValid,
    fileNameLengthIssues,
    fileValidationStatuses,
    mappingValidForFile,
    singleRequestFileSizeIssues,
    sourceFormat,
    uploadFileSizeIssues
  ]);

  // Check if any file is still being analyzed (no validation status yet)
  const isAnalyzing = useMemo(() => {
    if (sourceFormat === SourceFormat.arcgis_xlsx) return false;
    return acceptedFiles.some(file => !fileValidationStatuses[file.name]);
  }, [acceptedFiles, fileValidationStatuses, sourceFormat]);

  const headerGuideHeaders = useMemo(() => {
    if (!uploadForm) return undefined;
    if (sourceFormat === SourceFormat.arcgis_xlsx) return undefined;
    if (uploadForm === 'measurements' && uploadMode === UploadMode.REVISIONS) {
      return TableHeadersByFormType.measurements.filter(header => header.label !== 'errors').map(header => header.label);
    }
    return RequiredTableHeadersByFormType[uploadForm]?.map(header => header.label);
  }, [uploadForm, uploadMode, sourceFormat]);

  const validationHeaders = useMemo(() => {
    if (!uploadForm) return undefined;
    if (sourceFormat === SourceFormat.arcgis_xlsx) return undefined;
    if (uploadForm === 'measurements' && uploadMode === UploadMode.REVISIONS) {
      return undefined;
    }
    return RequiredTableHeadersByFormType[uploadForm]?.map(header => header.label);
  }, [uploadForm, uploadMode, sourceFormat]);

  const headerGuideLabel =
    uploadForm === 'measurements' && uploadMode === UploadMode.REVISIONS
      ? 'Allowed canonical headers for revision uploads (edited app exports with aliases like StemGUID, MeasuredDBH, and QuadratName are also accepted):'
      : "Required headers (order doesn't matter):";

  return (
    <Box sx={{ display: 'flex', flex: 1, flexDirection: 'column', maxHeight: '90vh', overflow: 'hidden' }}>
      {/* Header Section - Compact */}
      <Sheet sx={{ p: 3, borderBottom: '1px solid', borderColor: 'divider' }}>
        <Stack spacing={2}>
          <Stack direction="row" justifyContent="space-between" alignItems="center">
            <Stack direction="row" spacing={2} alignItems="center">
              <Typography level="title-lg">File Upload</Typography>
              <Chip size="md" variant="solid" color="success">
                {uploadForm}
              </Chip>
            </Stack>

            <JoyButton variant="plain" size="sm" startDecorator={<InfoIcon />} onClick={() => setShowHeaderHelp(!showHeaderHelp)}>
              {showHeaderHelp ? 'Hide' : 'Show'} Header Guide
            </JoyButton>
          </Stack>

          {showHeaderHelp && (
            <Card variant="soft" color="primary" sx={{ mt: 2 }}>
              <CardContent>
                <Typography level="body-sm" sx={{ mb: 1 }}>
                  {headerGuideLabel}
                </Typography>
                <Stack direction="row" spacing={1} sx={{ flexWrap: 'wrap', gap: 1 }}>
                  {headerGuideHeaders?.map((header, index) => (
                    <Chip key={index} size="sm" variant="outlined">
                      {header}
                    </Chip>
                  ))}
                </Stack>
              </CardContent>
            </Card>
          )}
        </Stack>
      </Sheet>

      {/* Main Content Area */}
      <Box sx={{ flex: 1, overflow: 'hidden', p: 3 }}>
        <Box
          sx={{
            display: 'flex',
            gap: 3,
            height: '100%',
            flexDirection: { xs: 'column', md: 'row' }
          }}
        >
          {/* Left Side - File Upload */}
          <Box
            sx={{
              flex: { xs: '1', md: '0 0 40%' },
              minWidth: { xs: 'auto', md: '300px' },
              minHeight: 0,
              overflowY: 'auto'
            }}
          >
            <Stack spacing={3} sx={{ minHeight: '100%' }}>
              {uploadForm && uploadsWholeFileInOneRequest(uploadForm) && (
                <Typography level="body-sm">
                  Each file is saved together. Maximum {MAX_SINGLE_REQUEST_FILE_SIZE_MB} MB and {MAX_REFERENCE_UPLOAD_ROWS.toLocaleString('en-US')} rows per
                  file.
                </Typography>
              )}
              <DropzoneCompact
                onChange={handleFileChange}
                hasFiles={acceptedFiles.length > 0}
                sourceFormat={sourceFormat}
                allowMultipleFiles={!isQuadratsForm}
              />
              {isQuadratsForm && (
                <Alert color="neutral" variant="soft" sx={{ textAlign: 'left' }} aria-label="Quadrat coordinate convention">
                  <Typography level="body-sm">
                    StartX/StartY must identify each quadrat&apos;s south-west (lower-left) corner, measured from the plot&apos;s south-west origin. Files
                    recorded against a different corner have to be converted before upload.
                  </Typography>
                </Alert>
              )}
              {acceptedFiles.length > 0 && (
                <Stack spacing={2}>
                  {/* Validation Error Alert */}
                  {allValidationIssues.length > 0 && (
                    <Alert color="danger" variant="soft" startDecorator={<ErrorOutlineIcon />} sx={{ textAlign: 'left' }}>
                      <Box>
                        <Typography level="title-sm" color="danger">
                          File Validation Issues
                        </Typography>
                        {allValidationIssues.map(({ fileName, issues }) => (
                          <Box key={fileName} sx={{ mt: 1 }}>
                            <Typography level="body-sm" sx={{ fontWeight: 'bold' }}>
                              {fileName}:
                            </Typography>
                            {issues.map((issue, idx) => (
                              <Typography key={idx} level="body-xs" sx={{ ml: 1 }}>
                                • {issue}
                              </Typography>
                            ))}
                          </Box>
                        ))}
                      </Box>
                    </Alert>
                  )}

                  {/* Quadrat Geometry Preflight — bounds could not be checked, but bounds-independent
                      checks still ran. This is advisory and does not block Continue. */}
                  {isQuadratsForm && quadratPlotDimensionsUnvalidated && (
                    <Alert color="warning" variant="soft" startDecorator={<WarningAmberIcon />} sx={{ textAlign: 'left' }}>
                      <Box>
                        <Typography level="title-sm" color="warning">
                          Quadrat Geometry Could Not Be Validated
                        </Typography>
                        <Typography level="body-sm" sx={{ mt: 0.5 }}>
                          This plot has no DimensionX/DimensionY on record, so the plot-bounds checks could not run against it. Overlap, duplicate-name, and
                          per-row checks (missing or non-numeric coordinates) still completed normally. You may continue, but record the plot dimensions to
                          restore full bounds validation.
                        </Typography>
                      </Box>
                    </Alert>
                  )}

                  {/* Quadrat Geometry Preflight — advisory client-side check; Task 11 owns server enforcement */}
                  {isQuadratsForm && Object.keys(quadratPreflightIssuesByFile).length > 0 && (
                    <Alert color="danger" variant="soft" startDecorator={<ErrorOutlineIcon />} sx={{ textAlign: 'left' }}>
                      <Box sx={{ width: '100%' }}>
                        <Typography level="title-sm" color="danger">
                          {quadratPreflightTotalIssueCount} quadrat geometry problem{quadratPreflightTotalIssueCount === 1 ? '' : 's'} found
                        </Typography>
                        <Box sx={{ mt: 1, maxHeight: QUADRAT_ISSUES_LIST_MAX_HEIGHT_PX, overflowY: 'auto' }}>
                          {Object.entries(quadratPreflightIssuesByFile).map(([fileName, issues]) => {
                            const shownIssues = issues.slice(0, MAX_QUADRAT_ISSUES_SHOWN_PER_FILE);
                            const hiddenCount = issues.length - shownIssues.length;
                            return (
                              <Box key={fileName} sx={{ mt: 1 }}>
                                <Typography level="body-sm" sx={{ fontWeight: 'bold' }}>
                                  {fileName}: {issues.length} issue{issues.length === 1 ? '' : 's'}
                                </Typography>
                                {shownIssues.map((issue, idx) => (
                                  <Typography key={idx} level="body-xs" sx={{ ml: 1 }}>
                                    • {issue.quadratName}: {issue.message}
                                  </Typography>
                                ))}
                                {hiddenCount > 0 && (
                                  <Typography level="body-xs" sx={{ ml: 1, fontStyle: 'italic' }}>
                                    Showing the first {shownIssues.length} of {issues.length} issues for this file — {hiddenCount} more not shown. Fix the
                                    issues above and re-check, or narrow the file, to see the rest.
                                  </Typography>
                                )}
                              </Box>
                            );
                          })}
                        </Box>
                      </Box>
                    </Alert>
                  )}

                  {/* Quadrat Geometry Preflight — overlapping footprints are warn-and-acknowledge,
                      not a refusal: surveyed quadrats can genuinely overlap, so the uploader
                      confirms they reflect field measurements. The confirmation text is sent with
                      the upload and recorded server-side for provenance. */}
                  {isQuadratsForm && quadratPreflightHasOverlapWarnings && (
                    <Alert color="warning" variant="soft" startDecorator={<WarningAmberIcon />} sx={{ textAlign: 'left' }}>
                      <Box sx={{ width: '100%' }}>
                        <Typography level="title-sm" color="warning">
                          Overlapping Quadrat Footprints Detected
                        </Typography>
                        <Typography level="body-sm" sx={{ mt: 0.5 }}>
                          Overlaps can be genuine field measurements. Review the pairs below; if they match what was measured in the field, confirm to continue.
                          The confirmation is stored with this upload.
                        </Typography>
                        <Box sx={{ mt: 1, maxHeight: QUADRAT_ISSUES_LIST_MAX_HEIGHT_PX, overflowY: 'auto' }}>
                          {Object.entries(quadratOverlapWarningsByFile).map(([fileName, warnings]) => {
                            const shownWarnings = warnings.slice(0, MAX_QUADRAT_ISSUES_SHOWN_PER_FILE);
                            const hiddenCount = warnings.length - shownWarnings.length;
                            return (
                              <Box key={fileName} sx={{ mt: 1 }}>
                                <Typography level="body-sm" sx={{ fontWeight: 'bold' }}>
                                  {fileName}: {warnings.length} overlap message{warnings.length === 1 ? '' : 's'}
                                </Typography>
                                {shownWarnings.map((warning, idx) => (
                                  <Typography key={idx} level="body-xs" sx={{ ml: 1 }}>
                                    • {warning.message}
                                  </Typography>
                                ))}
                                {hiddenCount > 0 && (
                                  <Typography level="body-xs" sx={{ ml: 1, fontStyle: 'italic' }}>
                                    Showing the first {shownWarnings.length} of {warnings.length} overlap messages for this file.
                                  </Typography>
                                )}
                              </Box>
                            );
                          })}
                          {serverQuadratOverlapSummaries.length > 0 && (
                            <Typography level="body-xs" sx={{ mt: 1 }}>
                              The server checked this file against the quadrats already recorded for this plot, so the pairs below can name quadrats that are
                              not in your file.
                            </Typography>
                          )}
                          {serverQuadratOverlapSummaries.map(summary => (
                            <Box key={summary.layoutSignature} sx={{ mt: 1 }}>
                              <Typography level="body-sm" sx={{ fontWeight: 'bold' }}>
                                Server validation: {summary.truncated ? `at least ${summary.minimumPairCount}` : summary.reportedPairCount} overlapping pair
                                {(summary.truncated ? summary.minimumPairCount : summary.reportedPairCount) === 1 ? '' : 's'}
                              </Typography>
                              {summary.pairs.slice(0, MAX_QUADRAT_ISSUES_SHOWN_PER_FILE).map(pair => (
                                <Typography key={pair.key} level="body-xs" sx={{ ml: 1 }}>
                                  • {pair.message}
                                </Typography>
                              ))}
                              {summary.truncated && (
                                <Typography level="body-xs" sx={{ ml: 1, fontStyle: 'italic' }}>
                                  This is a bounded sample. The confirmation is bound to the complete layout signature.
                                </Typography>
                              )}
                            </Box>
                          ))}
                          {allQuadratOverlapSummaries.some(summary => summary.truncated) && (
                            <Typography level="body-xs" sx={{ mt: 1, fontStyle: 'italic' }}>
                              One or more layouts contain at least 26 overlapping pairs. The displayed pairs are a bounded sample; the confirmation is bound to
                              each complete layout signature.
                            </Typography>
                          )}
                        </Box>
                        {/* eslint-disable-next-line jsx-a11y/control-has-associated-label -- Joy UI Checkbox `label` prop renders an associated <label> at runtime; the linter just doesn't parse the component */}
                        <Checkbox
                          sx={{ mt: 1.5 }}
                          label={QUADRAT_OVERLAP_ACKNOWLEDGMENT_STATEMENT}
                          slotProps={{ input: { 'aria-label': 'Acknowledge quadrat overlaps' } }}
                          checked={quadratOverlapsAcknowledged}
                          onChange={event =>
                            setQuadratOverlapAcknowledgment(event.target.checked ? buildQuadratOverlapAcknowledgment(currentOverlapSignatures) : null)
                          }
                        />
                      </Box>
                    </Alert>
                  )}

                  <Box
                    sx={{
                      display: 'flex',
                      gap: 2,
                      justifyContent: 'center',
                      flexWrap: 'wrap',
                      position: 'sticky',
                      bottom: 0,
                      zIndex: 2,
                      py: 1,
                      bgcolor: 'background.surface',
                      borderTop: '1px solid',
                      borderColor: 'divider'
                    }}
                  >
                    {mappingEnabled &&
                      (() => {
                        const firstFileNeedingMapping =
                          acceptedFiles.find(f => {
                            const status = fileValidationStatuses[f.name];
                            return status && !status.isValid && !mappingValidForFile(f.name);
                          })?.name ??
                          acceptedFiles[0]?.name ??
                          null;
                        return (
                          <JoyButton
                            data-testid="open-column-mapping"
                            variant="outlined"
                            color={mappingValid ? 'neutral' : 'primary'}
                            size="lg"
                            startDecorator={<TuneIcon />}
                            disabled={!firstFileNeedingMapping || !metadataFor(firstFileNeedingMapping)}
                            onClick={() => {
                              setMappingFile(firstFileNeedingMapping);
                              setMappingOpen(true);
                            }}
                          >
                            {allFilesValid || mappingValid ? 'Review column mapping' : 'Map columns (required)'}
                          </JoyButton>
                        );
                      })()}
                    <JoyButton
                      variant="solid"
                      color={allFilesValid && !quadratPreflightBlocksContinue ? 'primary' : 'neutral'}
                      size="lg"
                      disabled={acceptedFiles.length === 0 || !allFilesValid || isAnalyzing || quadratPreflightBlocksContinue}
                      onClick={handleInitialSubmit}
                      startDecorator={allFilesValid && !quadratPreflightBlocksContinue ? <CheckCircleIcon /> : <ErrorOutlineIcon />}
                      sx={{ flex: 1, maxWidth: 300 }}
                    >
                      {isAnalyzing || (isQuadratsForm && quadratPreflightRunning)
                        ? 'Analyzing files...'
                        : allFilesValid && !quadratPreflightBlocksContinue
                          ? sourceFormat === SourceFormat.arcgis_xlsx
                            ? 'Continue to pre-flight'
                            : `Continue Upload (${acceptedFiles.length} ${acceptedFiles.length === 1 ? 'file' : 'files'})`
                          : 'Fix validation errors to continue'}
                    </JoyButton>
                  </Box>
                </Stack>
              )}

              <Card variant="soft" sx={{ mt: 'auto' }}>
                <CardContent>
                  <Typography level="body-sm" sx={{ fontWeight: 'bold', mb: 1 }}>
                    💡 Upload Tips:
                  </Typography>
                  <Stack spacing={0.5}>
                    {sourceFormat === SourceFormat.arcgis_xlsx ? (
                      <>
                        <Typography level="body-xs">• Select one ArcGIS Field Maps .xlsx workbook</Typography>
                        <Typography level="body-xs">• Workbook columns are checked during pre-flight</Typography>
                        <Typography level="body-xs">• Diagnostics can be downloaded before import</Typography>
                      </>
                    ) : (
                      <>
                        <Typography level="body-xs">• CSV, TSV, and TXT files supported</Typography>
                        <Typography level="body-xs">• Delimiter detection happens automatically</Typography>
                        <Typography level="body-xs">• Preview your data before uploading</Typography>
                      </>
                    )}
                  </Stack>
                </CardContent>
              </Card>
            </Stack>
          </Box>

          {/* Right Side - File List and Preview */}
          <Box
            sx={{
              flex: { xs: '1', md: '0 0 60%' },
              minHeight: { xs: '400px', md: 'auto' }
            }}
          >
            <Box sx={{ height: '100%', overflow: 'hidden' }}>
              <FileListEnhanced
                acceptedFiles={acceptedFiles}
                dataViewActive={dataViewActive}
                setDataViewActive={setDataViewActive}
                expectedHeaders={headerGuideHeaders}
                validationHeaders={validationHeaders}
                onDelimiterChange={handleDelimiterChange}
                selectedDelimiters={selectedDelimiters}
                onRemoveFile={handleRemoveFile}
                onValidationStatusChange={handleValidationStatusChange}
                isArcgisWorkbook={sourceFormat === SourceFormat.arcgis_xlsx}
              />
            </Box>
          </Box>
        </Box>
      </Box>

      {/* Column Mapping Dialog (CSV measurements flow) */}
      {mappingEnabled && mappingFile && metadataFor(mappingFile) && effectiveMappingFor(mappingFile) && (
        <ColumnMappingDialog
          open={mappingOpen}
          format={SourceFormat.csv}
          fileName={mappingFile}
          metadata={metadataFor(mappingFile)!}
          mapping={effectiveMappingFor(mappingFile)!}
          onApply={m => {
            setColumnMappingForFile?.(mappingFile, m);
            setMappingOpen(false);
          }}
          onClose={() => setMappingOpen(false)}
        />
      )}

      {/* File Replacement Modal */}
      <Modal open={Boolean(fileToReplace)} onClose={() => setFileToReplace(null)}>
        <ModalDialog>
          <DialogTitle>Confirm File Replace</DialogTitle>
          <DialogContent>A file with the same name already exists. Do you want to replace it?</DialogContent>
          <DialogActions>
            <JoyButton variant="plain" color="neutral" onClick={() => setFileToReplace(null)}>
              Cancel
            </JoyButton>
            <JoyButton
              variant="solid"
              color="primary"
              onClick={async () => {
                if (fileToReplace) {
                  const index = acceptedFiles.findIndex(f => f.name === fileToReplace.name);
                  handleReplaceFile(index, fileToReplace);
                }
                setFileToReplace(null);
              }}
            >
              Replace
            </JoyButton>
          </DialogActions>
        </ModalDialog>
      </Modal>
    </Box>
  );
}
