'use client';

import React, { useRef, useState } from 'react';
import { Alert, Box, Button, Typography } from '@mui/joy';
import WarningIcon from '@mui/icons-material/Warning';
import CheckCircleIcon from '@mui/icons-material/CheckCircle';
import { useIsMounted } from '@/app/hooks/useismounted';
import { SourceFilesNotStored, storeSourceFile } from '@/components/uploadsystemhelpers/storesourcefile';

const SINGLE_FILE = 1;

function pluralizeFiles(fileCount: number): string {
  return fileCount === SINGLE_FILE ? 'file' : 'files';
}

export default function SourceFileStorageNotice({ sourceFilesNotStored }: Readonly<{ sourceFilesNotStored: SourceFilesNotStored | null | undefined }>) {
  const [filesNotStored, setFilesNotStored] = useState<File[]>(sourceFilesNotStored?.files ?? []);
  const [storedFileCount, setStoredFileCount] = useState<number | null>(null);
  const [isStoring, setIsStoring] = useState(false);
  const retryInFlightRef = useRef(false);
  const { isMountedRef } = useIsMounted();
  const scope = sourceFilesNotStored?.scope ?? null;

  const retryStoringFiles = async () => {
    if (retryInFlightRef.current || !scope) return;
    retryInFlightRef.current = true;
    setIsStoring(true);
    try {
      const stillNotStored: File[] = [];
      for (const file of filesNotStored) {
        const outcome = await storeSourceFile(file, scope);
        if (!outcome.stored) stillNotStored.push(file);
      }
      if (!isMountedRef.current) return;
      setFilesNotStored(stillNotStored);
      setStoredFileCount(stillNotStored.length === 0 ? filesNotStored.length : null);
    } finally {
      retryInFlightRef.current = false;
      if (isMountedRef.current) setIsStoring(false);
    }
  };

  if (storedFileCount !== null) {
    const subject = storedFileCount === SINGLE_FILE ? 'The source file is' : 'The source files are';
    return (
      <Alert color="success" variant="soft" role="status" startDecorator={<CheckCircleIcon />} sx={{ width: '100%', mt: 2, textAlign: 'left' }}>
        {`${subject} now stored.`}
      </Alert>
    );
  }
  if (filesNotStored.length === 0) return null;

  const fileNoun = pluralizeFiles(filesNotStored.length);
  const sourceFilePhrase = filesNotStored.length === SINGLE_FILE ? 'the source file was' : 'the source files were';
  return (
    <Alert
      color="warning"
      variant="soft"
      role="alert"
      startDecorator={<WarningIcon />}
      sx={{ width: '100%', mt: 2, textAlign: 'left', alignItems: 'flex-start' }}
    >
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }}>
        <Typography level="body-sm" sx={{ overflowWrap: 'anywhere' }}>
          {`Your data was loaded, but ${sourceFilePhrase} not stored: ${filesNotStored.map(file => file.name).join(', ')}.`}
        </Typography>
        {scope && (
          <Button
            size="sm"
            variant="outlined"
            color="warning"
            loading={isStoring}
            disabled={isStoring}
            onClick={retryStoringFiles}
            sx={{ alignSelf: 'flex-start' }}
          >
            {`Try storing the ${fileNoun} again`}
          </Button>
        )}
      </Box>
    </Alert>
  );
}
