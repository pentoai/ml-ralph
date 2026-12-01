/**
 * The error shape every domain validator returns
 */

export interface ValidationError {
  field: string;
  message: string;
}
