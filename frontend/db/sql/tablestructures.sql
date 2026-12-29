-- Ensure consistent charset across all tables to prevent collation mismatch errors
-- (e.g., when SP sets collation_connection = 'utf8mb4_0900_ai_ci' but tables use utf8mb3).
ALTER DATABASE CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;

create table if not exists attributes
(
    Code        varchar(10)                                                                                     not null,
    Description varchar(255)                                                                                    null,
    Status      enum ('alive', 'alive-not measured', 'dead', 'stem dead', 'broken below', 'omitted', 'missing') null,
    IsActive    tinyint(1) default 1                                                                            not null,
    DeletedAt   datetime                                                                                        null,
    unique_sig  varchar(500) as (concat_ws(_utf8mb4'#', coalesce(`Code`, _utf8mb4''),
                                           coalesce(`Description`, _utf8mb4''), coalesce(`Status`, _utf8mb4''),
                                           coalesce(`IsActive`, _utf8mb4''))) stored invisible,
    primary key (Code, IsActive),
    constraint uq_attributes_full
        unique (unique_sig)
);

create index idx_attributes_codes
    on attributes (Code);

create index idx_attributes_description
    on attributes (Description);

create index idx_attributes_status
    on attributes (Status);

create index idx_attributes_code_active
    on attributes (Code, IsActive);

-- failedmeasurements table removed: failures now stored in coremeasurements (StemGUID=NULL)
-- with error details in measurement_error_log + measurement_errors tables.

create table if not exists upload_errors
(
    UploadErrorID  int auto_increment
        primary key,
    FileID         varchar(255)                        null,
    BatchID        varchar(36)                         null,
    PlotID         int                                 null,
    CensusID       int                                 null,
    RowNumber      int                                 null,
    ErrorType      varchar(100)                        null,
    ErrorMessage   text                                null,
    RawRow         json                                null,
    CreatedAt      datetime default CURRENT_TIMESTAMP  null
);

create index idx_upload_errors_file_batch
    on upload_errors (FileID, BatchID);

create index idx_upload_errors_plot_census
    on upload_errors (PlotID, CensusID);

create table if not exists measurementssummary
(
    CoreMeasurementID int              not null,
    StemGUID          int              null,
    TreeID            int              null,
    SpeciesID         int              null,
    QuadratID         int              null,
    PlotID            int              not null,
    CensusID          int              not null,
    SpeciesName       varchar(64)      null,
    SubspeciesName    varchar(64)      null,
    SpeciesCode       varchar(25)      null,
    TreeTag           varchar(20)      null,
    StemTag           varchar(10)      null,
    StemLocalX        decimal(12, 6)   null,
    StemLocalY        decimal(12, 6)   null,
    StemPlotX         decimal(12, 6)   null,
    StemPlotY         decimal(12, 6)   null,
    QuadratName       varchar(255)     null,
    MeasurementDate   date             null,
    MeasuredDBH       decimal(12, 6)   null,
    MeasuredHOM       decimal(12, 6)   null,
    IsValidated       bit default b'0' null,
    Description       varchar(255)     null,
    Attributes        varchar(255)     null,
    RawCodes          varchar(255)     null,
    UserDefinedFields json             null,
    Errors            text             null,
    primary key (CoreMeasurementID)
);

create index idx_attributes
    on measurementssummary (Attributes);

create index idx_censusid
    on measurementssummary (CensusID);

create index idx_coremeasurementid
    on measurementssummary (CoreMeasurementID);

create index idx_description
    on measurementssummary (Description);

create index idx_isvalidated
    on measurementssummary (IsValidated);

create index idx_measureddbh
    on measurementssummary (MeasuredDBH);

create index idx_measuredhom
    on measurementssummary (MeasuredHOM);

create index idx_measurementdate
    on measurementssummary (MeasurementDate);

create index idx_mss_dup_detect
    on measurementssummary (CensusID, QuadratName, StemGUID, MeasurementDate, MeasuredDBH, MeasuredHOM, Attributes);

create index idx_mss_plot_census_scope
    on measurementssummary (PlotID, CensusID, MeasurementDate, StemGUID, IsValidated);

create index idx_plotid
    on measurementssummary (PlotID);

create index idx_quadratid
    on measurementssummary (QuadratID);

create index idx_quadratname
    on measurementssummary (QuadratName);

create index idx_speciescode
    on measurementssummary (SpeciesCode);

create index idx_speciesid
    on measurementssummary (SpeciesID);

create index idx_speciesname
    on measurementssummary (SpeciesName);

create index idx_stemid
    on measurementssummary (StemGUID);

create index idx_stemlocalx
    on measurementssummary (StemLocalX);

create index idx_stemlocaly
    on measurementssummary (StemLocalY);

create index idx_stemtag
    on measurementssummary (StemTag);

create index idx_subspeciesname
    on measurementssummary (SubspeciesName);

create index idx_treeid
    on measurementssummary (TreeID);

create index idx_treetag
    on measurementssummary (TreeTag);

create table if not exists plots
(
    PlotID                 int auto_increment
        primary key,
    PlotName               varchar(255)                                                        null,
    LocationName           varchar(255)                                                        null,
    CountryName            varchar(255)                                                        null,
    DimensionX             decimal(12, 6)                                                      null,
    DimensionY             decimal(12, 6)                                                      null,
    Area                   decimal(12, 6)                                                      null,
    GlobalX                decimal(15, 6)                                                      null,
    GlobalY                decimal(15, 6)                                                      null,
    GlobalZ                decimal(15, 6)                                                      null,
    GlobalCoordinatesEPSG  int unsigned                                                        null,
    PlotShape              varchar(255)                                                        null,
    PlotDescription        varchar(255)                                                        null,
    DefaultDimensionUnits  enum ('km', 'hm', 'dam', 'm', 'dm', 'cm', 'mm')        default 'm'  not null,
    DefaultCoordinateUnits enum ('km', 'hm', 'dam', 'm', 'dm', 'cm', 'mm')        default 'm'  not null,
    DefaultAreaUnits       enum ('km2', 'hm2', 'dam2', 'm2', 'dm2', 'cm2', 'mm2') default 'm2' not null,
    DefaultDBHUnits        enum ('km', 'hm', 'dam', 'm', 'dm', 'cm', 'mm')        default 'mm' not null,
    DefaultHOMUnits        enum ('km', 'hm', 'dam', 'm', 'dm', 'cm', 'mm')        default 'm'  not null,
    constraint uq_plots_plotname
        unique (PlotName)
);

create table if not exists census
(
    CensusID         int auto_increment
        primary key,
    PlotID           int                  null,
    StartDate        date                 null,
    EndDate          date                 null,
    Description      varchar(255)         null,
    PlotCensusNumber int                  null,
    IsActive         tinyint(1) default 1 not null,
    DeletedAt        datetime             null,
    constraint Census_Plots_PlotID_fk
        foreign key (PlotID) references plots (PlotID)
            on delete cascade,
    constraint uq_census_plot_number
        unique (PlotID, PlotCensusNumber)
);

create index idx_description
    on census (Description);

create index idx_enddate
    on census (EndDate);

create index idx_plotcensusnumber
    on census (PlotCensusNumber);

create index idx_census_plot_pcn_active
    on census (PlotID, PlotCensusNumber, IsActive);

create index idx_plotid
    on census (PlotID);

create index idx_startdate
    on census (StartDate);

create index idx_area
    on plots (Area);

create index idx_countryname
    on plots (CountryName);

create index idx_defaultareaunits
    on plots (DefaultAreaUnits);

create index idx_defaultcoordinateunits
    on plots (DefaultCoordinateUnits);

create index idx_defaultdbhunits
    on plots (DefaultDBHUnits);

create index idx_defaultdimensionunits
    on plots (DefaultDimensionUnits);

create index idx_defaulthomunits
    on plots (DefaultHOMUnits);

create index idx_dimensionx
    on plots (DimensionX);

create index idx_dimensiony
    on plots (DimensionY);

create index idx_globalx
    on plots (GlobalX);

create index idx_globaly
    on plots (GlobalY);

create index idx_globalz
    on plots (GlobalZ);

create index idx_locationname
    on plots (LocationName);

create index idx_plotdescription
    on plots (PlotDescription);

create index idx_plotname
    on plots (PlotName);

create index idx_plotshape
    on plots (PlotShape);

create table if not exists postvalidationqueries
(
    QueryID         int auto_increment
        primary key,
    QueryName       varchar(255)                null,
    QueryDefinition text                        null,
    Description     text                        null,
    IsEnabled       bit default b'0'            not null,
    LastRunAt       datetime                    null,
    LastRunResult   longtext                    null,
    LastRunStatus   enum ('success', 'failure') null,
    LastRunPlotID   int                         null,
    LastRunCensusID int                         null
);

create index idx_description
    on postvalidationqueries (Description(255));

create index idx_isenabled
    on postvalidationqueries (IsEnabled);

create index idx_lastrunat
    on postvalidationqueries (LastRunAt);

create index idx_lastrunresult
    on postvalidationqueries (LastRunResult(255));

create index idx_lastrunstatus
    on postvalidationqueries (LastRunStatus);

create index idx_lastruncontext
    on postvalidationqueries (LastRunPlotID, LastRunCensusID);

create index idx_querydefinition
    on postvalidationqueries (QueryDefinition(255));

create index idx_queryname
    on postvalidationqueries (QueryName);

create table if not exists quadrats
(
    QuadratID    int auto_increment
        primary key,
    PlotID       int                  null,
    QuadratName  varchar(255)         null,
    StartX       decimal(12, 6)       null,
    StartY       decimal(12, 6)       null,
    DimensionX   int                  null,
    DimensionY   int                  null,
    Area         decimal(12, 6)       null,
    QuadratShape varchar(255)         null,
    IsActive     tinyint(1) default 1 not null,
    DeletedAt    datetime             null,
    unique_sig   varchar(500) as (concat_ws(_utf8mb4'#', coalesce(`QuadratName`, _utf8mb4''),
                                            coalesce(`StartX`, _utf8mb4''), coalesce(`StartY`, _utf8mb4''),
                                            coalesce(`DimensionX`, _utf8mb4''), coalesce(`DimensionY`, _utf8mb4''),
                                            coalesce(`Area`, _utf8mb4''), coalesce(`QuadratShape`, _utf8mb4''),
                                            coalesce(`IsActive`, _utf8mb4''))) stored invisible,
    -- uq_quadrats_full (unique_sig) removed by migration 2026-12-11-01: unique_sig has no
    -- PlotID, so it stopped two plots of a site holding the same quadrats. The per-plot
    -- keys below enforce what a plot must not repeat.
    constraint unique_full_quadrat
        unique (PlotID, QuadratName, StartX, StartY, DimensionX, DimensionY, Area, IsActive),
    constraint uq_quadrats_active_name
        unique (PlotID, QuadratName, IsActive),
    constraint Quadrats_Plots_FK
        foreign key (PlotID) references plots (PlotID)
            on delete cascade
);

create index idx_area
    on quadrats (Area);

create index idx_dimensionx
    on quadrats (DimensionX);

create index idx_dimensiony
    on quadrats (DimensionY);

create index idx_plotid
    on quadrats (PlotID);

create index idx_quadratname
    on quadrats (QuadratName);

create index idx_quadrats_name_active
    on quadrats (QuadratName, IsActive);

create index idx_quadrats_plot_name_active
    on quadrats (PlotID, QuadratName, IsActive);

create index idx_quadratshape
    on quadrats (QuadratShape);

create index idx_startx
    on quadrats (StartX);

create index idx_starty
    on quadrats (StartY);

create table if not exists reference
(
    ReferenceID       int auto_increment
        primary key,
    PublicationTitle  varchar(64)  null,
    FullReference     varchar(255) null,
    DateOfPublication date         null,
    Citation          varchar(50)  null
);

create table if not exists family
(
    FamilyID    int auto_increment
        primary key,
    Family      varchar(32)          null,
    ReferenceID int                  null,
    IsActive    tinyint(1) default 1 not null,
    DeletedAt   datetime             null,
    constraint unique_families
        unique (Family),
    constraint Family_Reference_ReferenceID_fk
        foreign key (ReferenceID) references reference (ReferenceID)
            on delete cascade
);

create index idx_family
    on family (Family);

create index idx_referenceid
    on family (ReferenceID);

create table if not exists genus
(
    GenusID        int auto_increment
        primary key,
    FamilyID       int                  null,
    Genus          varchar(32)          null,
    ReferenceID    int                  null,
    GenusAuthority varchar(32)          null,
    IsActive       tinyint(1) default 1 not null,
    DeletedAt      datetime             null,
    constraint unique_genus
        unique (Genus, IsActive),
    constraint Genus_Family_FamilyID_fk
        foreign key (FamilyID) references family (FamilyID)
            on delete cascade,
    constraint Genus_Reference_ReferenceID_fk
        foreign key (ReferenceID) references reference (ReferenceID)
            on delete cascade
);

create index idx_familyid
    on genus (FamilyID);

create index idx_genus
    on genus (Genus);

create index idx_genusauthority
    on genus (GenusAuthority);

create index idx_referenceid
    on genus (ReferenceID);

create index idx_citation
    on reference (Citation);

create index idx_dateofpublication
    on reference (DateOfPublication);

create index idx_fullreference
    on reference (FullReference);

create index idx_publicationtitle
    on reference (PublicationTitle);

create table if not exists roles
(
    RoleID          int auto_increment
        primary key,
    RoleName        varchar(255)         null,
    RoleDescription varchar(255)         null,
    IsActive        tinyint(1) default 1 not null,
    DeletedAt       datetime             null,
    constraint unique_roles
        unique (RoleName, IsActive)
);

create table if not exists personnel
(
    PersonnelID int auto_increment
        primary key,
    FirstName   varchar(50)          null,
    LastName    varchar(50)          null,
    RoleID      int                  null,
    IsActive    tinyint(1) default 1 not null,
    DeletedAt   datetime             null,
    unique_sig  varchar(500) as (concat_ws(_utf8mb4'#', coalesce(`FirstName`, _utf8mb4''),
                                           coalesce(`LastName`, _utf8mb4''),
                                           coalesce(`IsActive`, _utf8mb4''))) stored invisible,
    constraint personnel_FirstName_LastName_RoleID__uindex
        unique (FirstName, LastName, IsActive),
    -- uq_personnel_full (unique_sig) intentionally removed in migration 45 because
    -- it was the same full-signature anti-pattern that produced the species and
    -- quadrats fan-out bugs. The named (FirstName, LastName, IsActive) constraint
    -- above is the real semantic key.
    constraint personnel_roles_RoleID_fk
        foreign key (RoleID) references roles (RoleID)
            on delete cascade
);

create table if not exists censusactivepersonnel
(
    CAPID       int auto_increment
        primary key,
    PersonnelID int null,
    CensusID    int null,
    constraint censusactivepersonnel_PersonnelID_CensusID_uindex
        unique (PersonnelID, CensusID),
    constraint censusactivepersonnel_census_CensusID_fk
        foreign key (CensusID) references census (CensusID)
            on update cascade on delete cascade,
    constraint censusactivepersonnel_personnel_PersonnelID_fk
        foreign key (PersonnelID) references personnel (PersonnelID)
            on update cascade on delete cascade
);

create index idx_firstname
    on personnel (FirstName);

create index idx_lastname
    on personnel (LastName);

create index idx_roleid
    on personnel (RoleID);

create index idx_roledescription
    on roles (RoleDescription);

create index idx_rolename
    on roles (RoleName);

create index roles_RoleName_RoleDescription_IsActive_index
    on roles (RoleName, RoleDescription, IsActive);

create table if not exists sitespecificvalidations
(
    ValidationID        int auto_increment
        primary key,
    ProcedureName       varchar(255)     not null,
    Description         text             null,
    Criteria            varchar(255)     null,
    Definition          text             null,
    ChangelogDefinition text             null,
    IsEnabled           bit default b'1' not null,
    constraint uq_sitespecificvalidations_procedurename
        unique (ProcedureName)
);

create table if not exists species
(
    SpeciesID           int auto_increment
        primary key,
    GenusID             int                  null,
    SpeciesCode         varchar(25)          null,
    SpeciesName         varchar(64)          null,
    SubspeciesName      varchar(64)          null,
    IDLevel             varchar(20)          null,
    SpeciesAuthority    varchar(128)         null,
    SubspeciesAuthority varchar(128)         null,
    FieldFamily         varchar(32)          null,
    Description         varchar(255)         null,
    ValidCode           varchar(255)         null,
    ReferenceID         int                  null,
    IsActive            tinyint(1) default 1 not null,
    DeletedAt           datetime             null,
    unique_sig          varchar(500) as (concat_ws(_utf8mb4'#', coalesce(`SpeciesCode`, _utf8mb4''),
                                                   coalesce(`SpeciesName`, _utf8mb4''),
                                                   coalesce(`SubspeciesName`, _utf8mb4''),
                                                   coalesce(`IDLevel`, _utf8mb4''),
                                                   coalesce(`SpeciesAuthority`, _utf8mb4''),
                                                   coalesce(`SubspeciesAuthority`, _utf8mb4''),
                                                   coalesce(`FieldFamily`, _utf8mb4''),
                                                   coalesce(`Description`, _utf8mb4''))) stored invisible,
    constraint uq_species_sig
        unique (unique_sig),
    constraint uq_species_active_code
        unique (SpeciesCode, IsActive),
    constraint Species_Genus_GenusID_fk
        foreign key (GenusID) references genus (GenusID)
            on delete cascade,
    constraint Species_Reference_ReferenceID_fk
        foreign key (ReferenceID) references reference (ReferenceID)
            on delete cascade
);

create index idx_description
    on species (Description);

create index idx_fieldfamily
    on species (FieldFamily);

create index idx_genusid
    on species (GenusID);

create index idx_idlevel
    on species (IDLevel);

create index idx_referenceid
    on species (ReferenceID);

create index idx_speciesauthority
    on species (SpeciesAuthority);

create index idx_speciescode
    on species (SpeciesCode);

create index idx_species_code_active
    on species (SpeciesCode, IsActive);

create index idx_speciesname
    on species (SpeciesName);

create index idx_subspeciesauthority
    on species (SubspeciesAuthority);

create index idx_subspeciesname
    on species (SubspeciesName);

create index idx_validcode
    on species (ValidCode);

create table if not exists specieslimits
(
    SpeciesLimitID int auto_increment
        primary key,
    SpeciesID      int                  null,
    PlotID         int                  null,
    CensusID       int                  null,
    LimitType      enum ('DBH')         null,
    UpperBound     decimal(12, 6)       null,
    LowerBound     decimal(12, 6)       null,
    IsActive       tinyint(1) default 1 not null,
    DeletedAt      datetime             null,
    constraint specieslimits_census_CensusID_fk
        foreign key (CensusID) references census (CensusID)
            on delete cascade,
    constraint specieslimits_plots_PlotID_fk
        foreign key (PlotID) references plots (PlotID)
            on delete cascade,
    constraint specieslimits_species_SpeciesID_fk
        foreign key (SpeciesID) references species (SpeciesID)
            on delete cascade
);

create index idx_limittype
    on specieslimits (LimitType);

create index idx_lowerbound
    on specieslimits (LowerBound);

create index idx_speciesid
    on specieslimits (SpeciesID);

create index idx_upperbound
    on specieslimits (UpperBound);

create table if not exists temporarymeasurements
(
    id              bigint unsigned auto_increment
        primary key,
    FileID          varchar(50)                         null,
    BatchID         varchar(36)                         not null,
    SessionID       varchar(64)                         null,
    SourceFormat    varchar(32) default 'csv'           not null,
    PlotID          int                                 null,
    CensusID        int                                 null,
    TreeTag         varchar(20)                         null,
    StemTag         varchar(10)                         null,
    SpeciesCode     varchar(25)                         null,
    QuadratName     varchar(255)                        null,
    LocalX          decimal(12, 6)                      null,
    LocalY          decimal(12, 6)                      null,
    PlotX           decimal(12, 6)                      null,
    PlotY           decimal(12, 6)                      null,
    DBH             decimal(12, 6)                      null,
    HOM             decimal(12, 6)                      null,
    MeasurementDate date                                null,
    Codes           varchar(255)                        null,
    Comments        varchar(255)                        null,
    PublishedStemID int unsigned                        null,
    UploadedAt      timestamp default CURRENT_TIMESTAMP null
);

create index idx_cid_md_dbh_hom_qn_tt
    on temporarymeasurements (CensusID, MeasurementDate, DBH, HOM, QuadratName, TreeTag);

create index idx_tm_tag_xy_cid
    on temporarymeasurements (StemTag, LocalX, LocalY, CensusID);

create index idx_tmpm_file_batch_census
    on temporarymeasurements (FileID, BatchID, CensusID);

create index ingest_temporarymeasurements_FBPC_index
    on temporarymeasurements (FileID, BatchID, PlotID, CensusID);

create index idx_tmpm_plot_census_file_batch
    on temporarymeasurements (PlotID, CensusID, FileID, BatchID);

create index temporarymeasurements_QuadratName_index
    on temporarymeasurements (QuadratName);

create index temporarymeasurements_TreeTag_SpeciesCode_index
    on temporarymeasurements (TreeTag, SpeciesCode);

create index idx_tmpm_session
    on temporarymeasurements (SessionID);

create table if not exists arcgis_import_sessions
(
    import_session_id           varchar(64)                         not null
        primary key,
    plot_id                     int                                 not null,
    census_id                   int                                 not null,
    user_id                     varchar(255)                        not null,
    file_id                     varchar(255)                        not null,
    row_count                   int                                 not null,
    warning_count               int                                 not null,
    summary_json                json                                not null,
    warnings_json               json                                not null,
    state                       varchar(32) default 'preflight'     not null,
    committed_file_id           varchar(255)                        null,
    committed_batch_id          varchar(64)                         null,
    committed_upload_session_id varchar(64)                         null,
    committed_row_count         int                                 null,
    committed_at                timestamp                           null,
    created_at                  timestamp default CURRENT_TIMESTAMP not null,
    updated_at                  timestamp default CURRENT_TIMESTAMP not null on update CURRENT_TIMESTAMP,
    committed_upload_mode           varchar(32)                         null,
    commit_attempt_id               varchar(64)                         null,
    census_replacement_completed_at timestamp default null              null,
    staging_next_row_index          int       default 0                 not null
);

create index idx_arcgis_import_scope
    on arcgis_import_sessions (plot_id, census_id, user_id, state);

create index idx_arcgis_import_committed_batch
    on arcgis_import_sessions (committed_batch_id);

create index idx_arcgis_import_created
    on arcgis_import_sessions (created_at);

create table if not exists arcgis_import_rows
(
    import_session_id varchar(64) not null,
    row_index         int         not null,
    row_json          json        not null,
    primary key (import_session_id, row_index),
    constraint fk_arcgis_import_rows_session
        foreign key (import_session_id) references arcgis_import_sessions (import_session_id)
            on delete cascade
);

create table if not exists trees
(
    TreeID    int auto_increment
        primary key,
    TreeTag   varchar(20)          null,
    SpeciesID int                  null,
    CensusID  int                  null,
    IsActive  tinyint(1) default 1 not null,
    DeletedAt datetime             null,
    constraint ux_trees_treetag_speciesid_censusid
        unique (TreeTag, SpeciesID, CensusID),
    constraint Trees_Species_SpeciesID_fk
        foreign key (SpeciesID) references species (SpeciesID)
            on delete cascade,
    constraint trees_census_CensusID_fk_2
        foreign key (CensusID) references census (CensusID)
            on update cascade on delete cascade
);

create table if not exists stems
(
    StemGUID        int auto_increment
        primary key,
    TreeID          int                  null,
    QuadratID       int                  null,
    CensusID        int                  null,
    StemCrossID     int                  null,
    PublishedStemID int unsigned         null,
    StemTag         varchar(10)          default '' not null,
    LocalX          decimal(12, 6)       null,
    LocalY          decimal(12, 6)       null,
    PlotX           decimal(12, 6)       null,
    PlotY           decimal(12, 6)       null,
    Moved           bit                  null,
    StemDescription varchar(255)         null,
    IsActive        tinyint(1) default 1 not null,
    DeletedAt       datetime             null,
    constraint ux_stems_coordinate
        unique (StemTag, TreeID, QuadratID, LocalX, LocalY, IsActive, CensusID),
    constraint ux_stems_treeid_stemtag_census
        unique (TreeID, StemTag, CensusID),
    constraint FK_Stems_Trees
        foreign key (TreeID) references trees (TreeID)
            on delete cascade,
    constraint stems_census_CensusID_fk_2
        foreign key (CensusID) references census (CensusID)
            on update cascade on delete cascade,
    constraint stems_quadrats_QuadratID_fk
        foreign key (QuadratID) references quadrats (QuadratID)
            on delete cascade
);

create table if not exists coremeasurements
(
    CoreMeasurementID int auto_increment
        primary key,
    CensusID          int                     null,
    StemGUID          int                     null,
    IsValidated       bit        default b'0' null,
    MeasurementDate   date                    null,
    MeasuredDBH       decimal(12, 6)          null,
    MeasuredHOM       decimal(12, 6)          null,
    Description       varchar(255)            null,
    UserDefinedFields json                    null,
    UploadFileID      varchar(255)            null,
    UploadBatchID     varchar(36)             null,
    RawTreeTag        varchar(20)             null,
    RawStemTag        varchar(10)             null,
    RawSpCode         varchar(25)             null,
    RawQuadrat        varchar(255)            null,
    RawX              decimal(12, 6)          null,
    RawY              decimal(12, 6)          null,
    RawPlotX          decimal(12, 6)          null,
    RawPlotY          decimal(12, 6)          null,
    RawCodes          varchar(255)            null,
    RawPublishedStemID int unsigned           null,
    RawComments       varchar(255)            null,
    SourceRowIndex    int                     null,
    IsActive          tinyint(1) default 1    not null,
    DeletedAt         datetime                null,
    constraint ux_measure_unique
        unique (StemGUID, CensusID, MeasurementDate, MeasuredDBH, MeasuredHOM),
    constraint FK_CoreMeasurements_Stems
        foreign key (StemGUID) references stems (StemGUID)
            on delete cascade,
    constraint coremeasurements_census_CensusID_fk
        foreign key (CensusID) references census (CensusID)
            on delete cascade
);

create table if not exists cmattributes
(
    CMAID             int auto_increment
        primary key,
    CoreMeasurementID int         null,
    Code              varchar(10) null,
    constraint unique_cm_attribute
        unique (CoreMeasurementID, Code),
    -- FK constraint removed to allow invalid attribute codes to be displayed for correction
    -- constraint CMAttributes_Attributes_Code_fk
    --     foreign key (Code) references attributes (Code)
    --         on delete cascade,
    constraint CMAttributes_CoreMeasurements_CoreMeasurementID_fk
        foreign key (CoreMeasurementID) references coremeasurements (CoreMeasurementID)
            on delete cascade
);

-- cmverrors table removed: replaced by measurement_errors + measurement_error_log tables.

create index idx_censusid
    on coremeasurements (CensusID);

create index idx_cm_stem_cid_date_dbh_hom
    on coremeasurements (StemGUID, CensusID, MeasurementDate, MeasuredDBH, MeasuredHOM);

create index idx_description
    on coremeasurements (Description);

create index idx_isvalidated
    on coremeasurements (IsValidated);

create index idx_measureddbh
    on coremeasurements (MeasuredDBH);

create index idx_measuredhom
    on coremeasurements (MeasuredHOM);

create index idx_measurementdate
    on coremeasurements (MeasurementDate);

create index idx_stemid
    on coremeasurements (StemGUID);

create index ix_cm_cid_date_dbh_hom
    on coremeasurements (CensusID, MeasurementDate, MeasuredDBH, MeasuredHOM);

create index idx_cm_uploadbatch_census
    on coremeasurements (UploadBatchID, CensusID);

create index idx_cm_census_active
    on coremeasurements (CensusID, IsActive);

create index idx_cm_census_validated_stem
    on coremeasurements (CensusID, IsValidated, IsActive, StemGUID);

create index idx_cm_stemguid_active
    on coremeasurements (StemGUID, IsActive);

create index idx_cm_uploadfile_census_stem
    on coremeasurements (UploadFileID, CensusID, StemGUID);

create index idx_cm_uploadfile_batch_census_stem
    on coremeasurements (UploadFileID, UploadBatchID, CensusID, StemGUID);

create index idx_cm_unresolved_lookup
    on coremeasurements (StemGUID, CensusID, UploadBatchID);

create unique index ux_cm_uploadbatch_rowindex
    on coremeasurements (UploadBatchID, SourceRowIndex);

create table if not exists measurement_errors
(
    ErrorID      int auto_increment
        primary key,
    ErrorSource  enum ('ingestion', 'validation') not null,
    ErrorCode    varchar(50)                      null,
    ErrorMessage text                             not null,
    constraint uq_measurement_error_source_code
        unique (ErrorSource, ErrorCode)
);

insert ignore into measurement_errors (ErrorSource, ErrorCode, ErrorMessage)
-- No semicolon characters inside string literals anywhere in this file: the test schema loader splits statements naively on semicolons.
values ('ingestion', 'MISSING_FIELD_TREETAG', 'Missing required field: TreeTag'),
       ('ingestion', 'MISSING_FIELD_STEMTAG', 'Missing required field: StemTag'),
       ('ingestion', 'MISSING_FIELD_SPECIESCODE', 'Missing required field: SpeciesCode'),
       ('ingestion', 'MISSING_FIELD_QUADRATNAME', 'Missing required field: QuadratName'),
       ('ingestion', 'MISSING_FIELD_DATE', 'Missing required field: MeasurementDate'),
       ('ingestion', 'MISSING_FIELD_LOCALX', 'Missing required field: LocalX'),
       ('ingestion', 'MISSING_FIELD_LOCALY', 'Missing required field: LocalY'),
       ('ingestion', 'INVALID_QUADRAT', 'Invalid quadrat reference'),
       ('ingestion', 'INVALID_SPECIES', 'Invalid species reference'),
       ('ingestion', 'AMBIGUOUS_QUADRAT', 'Quadrat name resolves to multiple active quadrats in the same plot'),
       ('ingestion', 'AMBIGUOUS_SPECIES', 'Species code resolves to multiple active species records'),
       ('ingestion', 'QUADRAT_MISMATCH', 'Quadrat mismatch across censuses'),
       ('ingestion', 'COORDINATE_DRIFT', 'Coordinate drift exceeds allowed threshold'),
       ('ingestion', 'DUPLICATE_ENTRY', 'Duplicate measurement row detected'),
       ('ingestion', 'DUPLICATE_TAG_STEMTAG', 'Duplicate TreeTag/StemTag within upload batch'),
       ('ingestion', 'NEGATIVE_DBH', 'DBH must be non-negative'),
       ('ingestion', 'NEGATIVE_HOM', 'HOM must be non-negative'),
       ('ingestion', 'INVALID_COORDINATE', 'Coordinate value is outside the accepted or storable range'),
       ('ingestion', 'FIELD_TOO_LONG', 'One or more fields exceed column length limits'),
       ('ingestion', 'MISSING_MEASUREMENT_DATA', 'Missing measurement data'),
       ('ingestion', 'AMBIGUOUS_PREVIOUS_MATCH', 'Ambiguous previous census match'),
       ('ingestion', 'MISSING_CENSUS_FOR_TREE', 'Tree insert blocked by missing census'),
       ('ingestion', 'MISSING_SPECIES_FOR_TREE', 'Tree insert blocked by missing species'),
       ('ingestion', 'TREE_RESOLUTION_FAILED', 'Tree resolution failed after tree materialization'),
       ('ingestion', 'STEM_TREE_RESOLUTION_FAILED', 'Stem resolution failed because no active tree matched'),
       ('ingestion', 'STEM_RESOLUTION_FAILED', 'Stem resolution failed after stem materialization'),
       ('ingestion', 'PUBLISHED_STEMID_CONFLICT', 'Uploaded PublishedStemID conflicts with an existing stem identity'),
       ('ingestion', 'MEASUREMENT_INSERT_SKIPPED', 'Measurement insert skipped during core materialization'),
       ('ingestion', 'DUPLICATE_TAG_CONFLICT', 'Conflicting duplicate TreeTag/StemTag rows detected in upload batch'),
       ('ingestion', 'DUPLICATE_TAG_CONFLICT_EXISTING', 'Conflicting TreeTag/StemTag matches existing census measurement'),
       ('ingestion', 'SQL_EXCEPTION', 'Ingestion SQL exception'),
       ('validation', '14', 'Invalid attribute code'),
       ('validation', '19', 'Validation ValidatePlotCoordinateConsistency'),
       ('validation', '20', 'Species mismatch from previous census'),
       ('validation', '21', 'Same-batch species conflict');

create table if not exists measurement_error_log
(
    MeasurementID int                               not null,
    ErrorID       int                               not null,
    CreatedAt     datetime default CURRENT_TIMESTAMP null,
    IsResolved    tinyint(1) default 0             not null,
    ResolvedAt    datetime                          null,
    PriorCensusID int                               null,
    PriorDBH      decimal(12, 6)                    null,
    PriorHOM      decimal(12, 6)                    null,
    primary key (MeasurementID, ErrorID),
    constraint measurement_error_log_coremeasurements_fk
        foreign key (MeasurementID) references coremeasurements (CoreMeasurementID)
            on delete cascade,
    constraint measurement_error_log_errors_fk
        foreign key (ErrorID) references measurement_errors (ErrorID)
            on delete restrict
);

create index idx_measurement_error_log_errorid
    on measurement_error_log (ErrorID);

create index idx_measurement_error_log_resolved
    on measurement_error_log (IsResolved, CreatedAt);

create index idx_mel_measurement_error_resolved
    on measurement_error_log (MeasurementID, ErrorID, IsResolved);

create index idx_me_error_source
    on measurement_errors (ErrorID, ErrorSource);

create table if not exists specimens
(
    SpecimenID     int auto_increment
        primary key,
    StemID         int                  null,
    PersonnelID    int                  null,
    SpecimenNumber int                  null,
    SpeciesID      int                  null,
    Herbarium      varchar(32)          null,
    Voucher        smallint unsigned    null,
    CollectionDate date                 null,
    DeterminedBy   varchar(64)          null,
    Description    varchar(255)         null,
    IsActive       tinyint(1) default 1 not null,
    DeletedAt      datetime             null,
    constraint specimens_personnel_PersonnelID_fk
        foreign key (PersonnelID) references personnel (PersonnelID)
            on delete cascade,
    constraint specimens_stems_StemID_fk
        foreign key (StemID) references stems (StemGUID)
            on delete cascade
);

create index idx_localx
    on stems (LocalX);

create index idx_localy
    on stems (LocalY);

create index idx_moved
    on stems (Moved);

create index idx_quadratid
    on stems (QuadratID);

create index idx_s_qid_st
    on stems (QuadratID, StemTag);

create index idx_stemdescription
    on stems (StemDescription);

create index idx_stemnumber
    on stems (StemCrossID);

create index idx_stems_census_crossid
    on stems (CensusID, StemCrossID);

create index idx_stems_stemtag_quadratid
    on stems (StemTag, QuadratID);

create index idx_stemtag
    on stems (StemTag);

create index idx_treeid
    on stems (TreeID);

create index idx_stems_tag_tree_census_active
    on stems (StemTag, TreeID, CensusID, IsActive);

create index idx_stems_tree_quadrat_census_active
    on stems (TreeID, QuadratID, CensusID, IsActive);

create index idx_stems_census_tree_tag_active
    on stems (CensusID, TreeID, StemTag, IsActive);

create index ix_stems_treeid_stemtag_quadratid
    on stems (TreeID, StemTag, QuadratID);

create index idx_stems_publishedstemid
    on stems (PublishedStemID);

create index idx_speciesid
    on trees (SpeciesID);

create index trees_TreeTag_index
    on trees (TreeTag);

create index idx_trees_tag_census_active
    on trees (TreeTag, CensusID, IsActive);

create index idx_trees_census_tag_active
    on trees (CensusID, TreeTag, IsActive);

create index idx_trees_tag_species_census_active
    on trees (TreeTag, SpeciesID, CensusID, IsActive);

create table if not exists unifiedchangelog
(
    ChangeID        int auto_increment,
    TableName       varchar(64)                         not null,
    RecordID        varchar(255)                        not null,
    Operation       enum ('INSERT', 'UPDATE', 'DELETE') not null,
    OldRowState     json                                null,
    NewRowState     json                                null,
    ChangeTimestamp datetime default CURRENT_TIMESTAMP  null,
    ChangedBy       varchar(64)                         null,
    PlotID          int                                 null,
    CensusID        int                                 null,
    primary key (ChangeID, TableName)
)
    partition by key (`TableName`) partitions 24;

create index idx_censusid
    on unifiedchangelog (CensusID);

create index idx_changedby
    on unifiedchangelog (ChangedBy);

create index idx_changetimestamp
    on unifiedchangelog (ChangeTimestamp);

create index idx_operation
    on unifiedchangelog (Operation);

create index idx_plotid
    on unifiedchangelog (PlotID);

create index idx_recordid
    on unifiedchangelog (RecordID);

create index idx_tablename
    on unifiedchangelog (TableName);

create table if not exists validationchangelog
(
    ValidationRunID    int auto_increment
        primary key,
    ProcedureName      varchar(255)                       not null,
    RunDateTime        datetime default CURRENT_TIMESTAMP not null,
    TargetRowID        int                                null,
    ValidationOutcome  enum ('Passed', 'Failed')          null,
    ErrorMessage       varchar(255)                       null,
    ValidationCriteria varchar(255)                       null,
    MeasuredValue      varchar(255)                       null,
    ExpectedValueRange varchar(255)                       null,
    AdditionalDetails  varchar(255)                       null
);

create table if not exists viewfulltable
(
    CoreMeasurementID          int auto_increment
        primary key,
    MeasurementDate            date                                                                null,
    MeasuredDBH                decimal(12, 6)                                                      null,
    MeasuredHOM                decimal(12, 6)                                                      null,
    Description                varchar(255)                                                        null,
    IsValidated                bit                                                    default b'0' null,
    PlotID                     int                                                                 null,
    PlotName                   varchar(255)                                                        null,
    LocationName               varchar(255)                                                        null,
    CountryName                varchar(255)                                                        null,
    DimensionX                 int                                                                 null,
    DimensionY                 int                                                                 null,
    PlotArea                   decimal(12, 6)                                                      null,
    PlotGlobalX                decimal(15, 6)                                                      null,
    PlotGlobalY                decimal(15, 6)                                                      null,
    PlotGlobalZ                decimal(15, 6)                                                      null,
    PlotGlobalCoordinatesEPSG  int unsigned                                                        null,
    PlotShape                  varchar(255)                                                        null,
    PlotDescription            varchar(255)                                                        null,
    PlotDefaultDimensionUnits  enum ('km', 'hm', 'dam', 'm', 'dm', 'cm', 'mm')        default 'm'  not null,
    PlotDefaultCoordinateUnits enum ('km', 'hm', 'dam', 'm', 'dm', 'cm', 'mm')        default 'm'  not null,
    PlotDefaultAreaUnits       enum ('km2', 'hm2', 'dam2', 'm2', 'dm2', 'cm2', 'mm2') default 'm2' not null,
    PlotDefaultDBHUnits        enum ('km', 'hm', 'dam', 'm', 'dm', 'cm', 'mm')        default 'mm' not null,
    PlotDefaultHOMUnits        enum ('km', 'hm', 'dam', 'm', 'dm', 'cm', 'mm')        default 'm'  not null,
    CensusID                   int                                                                 null,
    CensusStartDate            date                                                                null,
    CensusEndDate              date                                                                null,
    CensusDescription          varchar(255)                                                        null,
    PlotCensusNumber           int                                                                 null,
    QuadratID                  int                                                                 null,
    QuadratName                varchar(255)                                                        null,
    QuadratDimensionX          int                                                                 null,
    QuadratDimensionY          int                                                                 null,
    QuadratArea                decimal(12, 6)                                                      null,
    QuadratStartX              decimal(12, 6)                                                      null,
    QuadratStartY              decimal(12, 6)                                                      null,
    QuadratShape               varchar(255)                                                        null,
    TreeID                     int                                                                 null,
    TreeTag                    varchar(20)                                                         null,
    StemGUID                   int                                                                 null,
    StemTag                    varchar(10)                                                         null,
    StemLocalX                 decimal(12, 6)                                                      null,
    StemLocalY                 decimal(12, 6)                                                      null,
    StemPlotX                  decimal(12, 6)                                                      null,
    StemPlotY                  decimal(12, 6)                                                      null,
    SpeciesID                  int                                                                 null,
    SpeciesCode                varchar(25)                                                         null,
    SpeciesName                varchar(64)                                                         null,
    SubspeciesName             varchar(64)                                                         null,
    SubspeciesAuthority        varchar(128)                                                        null,
    SpeciesIDLevel             varchar(20)                                                         null,
    GenusID                    int                                                                 null,
    Genus                      varchar(32)                                                         null,
    GenusAuthority             varchar(32)                                                         null,
    FamilyID                   int                                                                 null,
    Family                     varchar(32)                                                         null,
    Attributes                 varchar(255)                                                        null,
    RawCodes                   varchar(255)                                                        null,
    UserDefinedFields          json                                                                null
);

-- =====================================================================================
-- Upload Session Tracking Tables
-- =====================================================================================

create table if not exists upload_sessions
(
    session_id        varchar(64)                                                                                                                                not null primary key,
    schema_name       varchar(64)                                                                                                                                not null,
    plot_id           int                                                                                                                                        not null,
    census_id         int                                                                                                                                        not null,
    user_id           varchar(255)                                                                                                                               not null,
    state             enum ('initialized', 'uploading', 'uploaded', 'processing', 'collapsing', 'completed', 'failed', 'abandoned', 'cleaned_up') default 'initialized' not null,
    file_id           varchar(255)                                                                                                                               null,
    total_chunks      int                                                                                                                         default 0     null,
    uploaded_chunks   int                                                                                                                         default 0     null,
    processed_batches int                                                                                                                         default 0     null,
    total_batches     int                                                                                                                         default 0     null,
    last_heartbeat    timestamp                                                                                                                   default CURRENT_TIMESTAMP null,
    created_at        timestamp                                                                                                                   default CURRENT_TIMESTAMP null,
    updated_at        timestamp                                                                                                                   default CURRENT_TIMESTAMP null on update CURRENT_TIMESTAMP,
    error_message     text                                                                                                                                       null,
    idempotency_key   varchar(255)                                                                                                                               null,
    mode              varchar(32)                                                                                                                                null,
    -- Set once, in its own final transaction after every census-cleanup window has
    -- committed, so a second file in the same session never re-runs a replacement
    -- that already happened. NULL after an interrupted cleanup: re-running finishes it.
    census_replacement_completed_at timestamp                                                                                                     default null  null,
    -- Reference-table twin of the marker above: set once, in the same transaction
    -- as the species/attributes/personnel reset, so a second file in the same
    -- session never deletes the rows the first file just wrote (#472).
    reference_replacement_completed_at timestamp                                                                                                  default null  null,
    active_scope_key  varchar(255) as (case
                                           when (`state` in ('initialized', 'uploading', 'uploaded', 'processing', 'collapsing'))
                                               then concat_ws('#', `schema_name`, `plot_id`, `census_id`)
                                           else null end) stored
);

create index idx_state
    on upload_sessions (state);

create index idx_heartbeat
    on upload_sessions (last_heartbeat);

create index idx_plot_census
    on upload_sessions (plot_id, census_id);

create index idx_idempotency
    on upload_sessions (idempotency_key);

create unique index uq_upload_sessions_active_scope
    on upload_sessions (active_scope_key);

create table if not exists uploadintegrityalerts
(
    id               int auto_increment primary key,
    uploadId         varchar(50)                                     not null,
    severity         enum ('info', 'warning', 'critical')            not null default 'warning',
    type             varchar(50)                                     not null,
    message          text                                            not null,
    fileID           varchar(50)                                     not null,
    batchID          varchar(50)                                     not null,
    plotID           int                                             not null,
    censusID         int                                             not null,
    sourceRecords    int                                             not null,
    processedRecords int                                             not null,
    failedRecords    int                                             not null,
    missingRecords   int                                             not null,
    details          json                                            null,
    resolved         tinyint(1)                                      default 0 null,
    resolvedAt       datetime                                        null,
    resolvedBy       varchar(100)                                    null,
    resolution       text                                            null,
    createdAt        datetime                                        default CURRENT_TIMESTAMP null
);

create index idx_alerts_uploadid
    on uploadintegrityalerts (uploadId);

create index idx_alerts_severity
    on uploadintegrityalerts (severity);

create index idx_alerts_type
    on uploadintegrityalerts (type);

create index idx_alerts_fileid
    on uploadintegrityalerts (fileID);

create index idx_alerts_batchid
    on uploadintegrityalerts (batchID);

create index idx_alerts_resolved
    on uploadintegrityalerts (resolved);

create index idx_alerts_created
    on uploadintegrityalerts (createdAt);

create table if not exists uploadmetrics
(
    id                         int auto_increment primary key,
    uploadId                   varchar(50)                                          not null,
    fileID                     varchar(50)                                          not null,
    batchID                    varchar(50)                                          not null,
    schema_name                varchar(100)                                         not null,
    plotID                     int                                                  not null,
    censusID                   int                                                  not null,
    sourceRecords              int                                                  not null default 0,
    processedRecords           int                                                  not null default 0,
    failedRecords              int                                                  not null default 0,
    missingRecords             int                                                  not null default 0,
    dataLossDetected           tinyint(1)                                           default 0 null,
    referentialIntegrityPassed tinyint(1)                                           null,
    duplicatesDetected         tinyint(1)                                           default 0 null,
    durationMs                 int                                                  null,
    attemptsNeeded             int                                                  default 1 null,
    status                     enum ('pending', 'processing', 'completed', 'failed') default 'pending' null,
    errorMessage               text                                                 null,
    startTime                  datetime                                             not null,
    endTime                    datetime                                             null,
    createdAt                  datetime                                             default CURRENT_TIMESTAMP null,
    constraint uq_uploadmetrics_uploadid
        unique (uploadId)
);

create index idx_uploadmetrics_fileid
    on uploadmetrics (fileID);

create index idx_uploadmetrics_batchid
    on uploadmetrics (batchID);

create index idx_uploadmetrics_plotid
    on uploadmetrics (plotID);

create index idx_uploadmetrics_censusid
    on uploadmetrics (censusID);

create index idx_uploadmetrics_status
    on uploadmetrics (status);

-- =====================================================================================
-- Validation Runs (background validation tracking)
-- =====================================================================================

create table if not exists validation_runs
(
    RunID          int auto_increment primary key,
    PlotID         int                                                      not null,
    CensusID       int                                                      not null,
    Status         enum ('running', 'completed', 'failed', 'cancelled')     not null default 'running',
    TotalSteps     int                                                      not null default 0,
    CompletedSteps int                                                      not null default 0,
    FailedSteps    int                                                      not null default 0,
    CurrentStep    varchar(100)                                             null,
    ErrorMessages  json                                                     null,
    StartedAt      datetime                                                 default CURRENT_TIMESTAMP not null,
    LastHeartbeatAt datetime                                                null,
    CompletedAt    datetime                                                 null
);

create index idx_validation_runs_active
    on validation_runs (PlotID, CensusID, Status);

create index idx_uploadmetrics_dataloss
    on uploadmetrics (dataLossDetected);

create index idx_uploadmetrics_starttime
    on uploadmetrics (startTime);

create index idx_uploadmetrics_batch_census_status
    on uploadmetrics (batchID, censusID, status) comment 'Composite index for idempotency check in bulkingestionprocess';

-- =====================================================================================
-- Views
-- =====================================================================================

-- Surfaces upload batches where rows were truly lost (unaccounted for after ingestion).
-- Validation failures are NOT data loss — they are stored in coremeasurements with StemGUID=NULL.
-- This view only returns rows when sourceRecords > processedRecords + failedRecords.
CREATE OR REPLACE VIEW uploaddatalossreport AS
SELECT
    um.fileID           AS FileID,
    um.batchID          AS BatchID,
    um.plotID           AS PlotID,
    um.censusID         AS CensusID,
    um.sourceRecords    AS SourceRecords,
    um.processedRecords AS ProcessedRecords,
    um.failedRecords    AS FailedRecords,
    um.missingRecords   AS MissingRecords,
    um.status           AS Status,
    um.errorMessage     AS ErrorMessage,
    um.startTime        AS StartTime,
    um.endTime          AS EndTime
FROM uploadmetrics um
WHERE um.status IN ('completed', 'failed')
  AND um.missingRecords > 0;

-- Flattens the species/genus/family taxonomy hierarchy into one row per species.
-- Backs the alltaxonomies datagrid (DatagridType.alltaxonomiesview) and its upload
-- review step. Column names mirror the base tables so GenericMapper maps them
-- directly. LEFT JOINs keep a species visible even if its genus/family is missing.
CREATE OR REPLACE VIEW alltaxonomiesview AS
SELECT s.SpeciesID           AS SpeciesID,
       f.FamilyID            AS FamilyID,
       g.GenusID             AS GenusID,
       f.Family              AS Family,
       g.Genus               AS Genus,
       g.GenusAuthority      AS GenusAuthority,
       s.SpeciesCode         AS SpeciesCode,
       s.SpeciesName         AS SpeciesName,
       s.SubspeciesName      AS SubspeciesName,
       s.IDLevel             AS IDLevel,
       s.SpeciesAuthority    AS SpeciesAuthority,
       s.SubspeciesAuthority AS SubspeciesAuthority,
       s.ValidCode           AS ValidCode,
       s.FieldFamily         AS FieldFamily,
       s.Description         AS Description
FROM species s
         LEFT JOIN genus g ON s.GenusID = g.GenusID AND g.IsActive IS TRUE
         LEFT JOIN family f ON g.FamilyID = f.FamilyID AND f.IsActive IS TRUE
WHERE s.IsActive IS TRUE;

-- Resolves each active stem to its full taxonomy via its tree's species.
-- Backs the stemtaxonomies datagrid (DatagridType.stemtaxonomiesview).
CREATE OR REPLACE VIEW stemtaxonomiesview AS
SELECT st.StemGUID           AS StemGUID,
       t.TreeID              AS TreeID,
       s.SpeciesID           AS SpeciesID,
       g.GenusID             AS GenusID,
       f.FamilyID            AS FamilyID,
       st.QuadratID          AS QuadratID,
       st.StemTag            AS StemTag,
       t.TreeTag             AS TreeTag,
       s.SpeciesCode         AS SpeciesCode,
       f.Family              AS Family,
       g.Genus               AS Genus,
       s.SpeciesName         AS SpeciesName,
       s.SubspeciesName      AS SubspeciesName,
       s.ValidCode           AS ValidCode,
       g.GenusAuthority      AS GenusAuthority,
       s.SpeciesAuthority    AS SpeciesAuthority,
       s.SubspeciesAuthority AS SubspeciesAuthority,
       s.IDLevel             AS IDLevel,
       s.FieldFamily         AS FieldFamily
FROM stems st
         JOIN trees t ON st.TreeID = t.TreeID AND t.IsActive IS TRUE
         JOIN species s ON t.SpeciesID = s.SpeciesID AND s.IsActive IS TRUE
         LEFT JOIN genus g ON s.GenusID = g.GenusID AND g.IsActive IS TRUE
         LEFT JOIN family f ON g.FamilyID = f.FamilyID AND f.IsActive IS TRUE
WHERE st.IsActive IS TRUE;
