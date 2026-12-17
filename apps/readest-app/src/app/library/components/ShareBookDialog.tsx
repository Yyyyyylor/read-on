'use client';

import React from 'react';
import { Book } from '@/types/book';

interface ShareBookDialogProps {
  isOpen: boolean;
  book: Book | null;
  cfi?: string | null;
  onClose: () => void;
}

const ShareBookDialog: React.FC<ShareBookDialogProps> = () => null;

export default ShareBookDialog;
