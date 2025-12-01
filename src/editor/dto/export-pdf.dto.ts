import { IsString, IsOptional, IsIn } from 'class-validator';

export class ExportPdfDto {
    @IsString()
    @IsOptional()
    @IsIn(['flatten', 'annotations-only'])
    type?: 'flatten' | 'annotations-only';

    @IsOptional()
    formValues?: any;
}
