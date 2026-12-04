import {
  IsString,
  IsOptional,
  IsIn,
  IsArray,
  IsBoolean,
  ArrayMaxSize,
} from "class-validator";

export class ExportPdfDto {
  @IsString()
  @IsOptional()
  @IsIn(["flatten", "annotations-only"])
  type?: "flatten" | "annotations-only";

  @IsOptional()
  formValues?: any;

  @IsArray()
  @ArrayMaxSize(500)
  @IsOptional()
  edits?: any[];

  @IsBoolean()
  @IsOptional()
  sync?: boolean;
}
