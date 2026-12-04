import {
  IsString,
  IsOptional,
  IsIn,
  IsArray,
  IsBoolean,
  IsNotEmpty,
  ArrayMaxSize,
  IsObject,
  MaxLength,
} from "class-validator";

export class ExportPdfDto {
  @IsString()
  @IsOptional()
  @IsIn(["flatten", "annotations-only"])
  type?: "flatten" | "annotations-only";

  @IsOptional()
  formValues?: any;

  @IsObject()
  @IsOptional()
  fontMappings?: Record<string, string>;

  @IsString()
  @IsOptional()
  @MaxLength(128)
  password?: string;

  @IsArray()
  @ArrayMaxSize(500)
  @IsOptional()
  edits?: any[];

  @IsBoolean()
  @IsOptional()
  sync?: boolean;
}

export class ExportDirectDto {
  @IsString()
  @IsNotEmpty()
  fileId!: string;

  @IsArray()
  @ArrayMaxSize(200)
  @IsOptional()
  annotations?: any[];

  @IsArray()
  @ArrayMaxSize(500)
  @IsOptional()
  modifications?: any[];

  @IsObject()
  @IsOptional()
  formValues?: Record<string, any>;

  @IsObject()
  @IsOptional()
  fontMappings?: Record<string, string>;

  @IsString()
  @IsOptional()
  @MaxLength(128)
  password?: string;
}
